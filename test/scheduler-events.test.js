// Skipped health runs are visible (2026-10-27). The disk guard skipped every run for ~18h and
// the only trace was one log line per hour; the digest said nothing.

import { describe, it, before, after, mock } from 'node:test'
import assert from 'node:assert/strict'
import db from '../src/db.js'
import { checkDiskSpace, runHealthChecks } from '../src/health/checker.js'
import { recordSchedulerEvent, healthRuns24h } from '../src/services/scheduler-events.js'

const DIGEST = { Authorization: `Bearer ${process.env.DIGEST_API_KEY || 'test-digest-key'}` }
const at85 = async () => ({ blocks: 1000, bsize: 4096, bfree: 150 })

describe('skipped health runs', () => {
  before(() => db.prepare('DELETE FROM scheduler_events').run())
  after(() => db.prepare('DELETE FROM scheduler_events').run())

  it('the disk guard records why it skipped', async () => {
    assert.equal(await checkDiskSpace({ statfsFn: at85, database: db }), 'skip')
    const e = db.prepare("SELECT job, event, reason, detail FROM scheduler_events ORDER BY id DESC LIMIT 1").get()
    assert.deepEqual({ ...e, detail: undefined }, { job: 'health', event: 'skipped', reason: 'disk-guard', detail: undefined })
    assert.match(e.detail, /85\.0%/)
  })

  it('the digest reports skipped runs in the last 24h with their reasons', async () => {
    recordSchedulerEvent(db, { job: 'health', event: 'skipped', reason: 'previous-run-active' })
    const { startServer, stopServer } = await import('./helpers/server.js')
    const base = await startServer()
    try {
      const d = await (await fetch(`${base}/api/v1/digest`, { headers: DIGEST })).json()
      assert.equal(d.health_runs.skipped_24h, 2)
      assert.deepEqual(d.health_runs.skip_reasons, { 'disk-guard': 1, 'previous-run-active': 1 })
    } finally {
      await stopServer()
    }
  })

  it('[health] Done carries DB file size and freelist, and a completed run is recorded', async () => {
    const lines = []
    const log = mock.method(console, 'log', (...a) => lines.push(a.join(' ')))
    try {
      await runHealthChecks({ checkDisk: async () => 'continue' })
    } finally {
      log.mock.restore()
    }
    const done = lines.find(l => l.startsWith('[health] Done'))
    assert.match(done, /db_bytes=\d+ freelist=\d+/)
    const e = db.prepare("SELECT event FROM scheduler_events WHERE job = 'health' ORDER BY id DESC LIMIT 1").get()
    assert.equal(e.event, 'completed')
  })

  it('healthRuns24h and /api/v1/digest report aborted_24h, last_aborted_at, and last_aborted alongside existing keys', async () => {
    const abortDetail = JSON.stringify({
      elapsed_ms: 3300123,
      checked: 42,
      total: 100,
      phase: 'sweep',
      in_flight: [{ url: 'https://hung.example.test/api', elapsed_ms: 120000 }],
    })
    recordSchedulerEvent(db, {
      job: 'health',
      event: 'aborted',
      reason: 'hard-timeout',
      detail: abortDetail,
    })

    const summary = healthRuns24h(db)
    assert.equal(summary.aborted_24h, 1)
    assert.ok(summary.last_aborted_at, 'last_aborted_at must be non-null')
    assert.equal(summary.last_aborted, abortDetail)
    // Preserve all 5 existing keys
    for (const key of ['skipped_24h', 'skip_reasons', 'completed_24h', 'last_completed_at', 'last_completed']) {
      assert.ok(key in summary, `Expected existing key ${key} in healthRuns24h()`)
    }

    const { startServer, stopServer } = await import('./helpers/server.js')
    const base = await startServer()
    try {
      const d = await (await fetch(`${base}/api/v1/digest?fresh=1`, { headers: DIGEST })).json()
      assert.equal(d.health_runs.aborted_24h, 1)
      assert.ok(d.health_runs.last_aborted_at)
      assert.equal(d.health_runs.last_aborted, abortDetail)
      assert.equal(typeof d.health_runs.skipped_24h, 'number')
      assert.equal(typeof d.health_runs.completed_24h, 'number')
    } finally {
      await stopServer()
    }
  })
})
