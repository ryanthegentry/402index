import db from '../db.js'
import { recordSchedulerEvent } from './scheduler-events.js'
import { runJob } from '../util/diag.js'

/**
 * In-flight guard for scheduled jobs. setInterval does not wait for the previous run, so a
 * slow pass longer than its interval would otherwise start a second one on top of it. A tick
 * that finds its job still running is skipped, logged, and recorded in scheduler_events.
 *
 * Shared between src/scheduler.js, src/services/backup.js, and future admin trigger routes
 * so scheduled ticks and manual triggers serialize on the exact same mutex.
 */
const runningJobs = new Set()

/** runJob returns fn's value as is when [diag] is off, so a sync job gives a non-promise. */
export function asPromise(call) {
  try {
    return Promise.resolve(call())
  } catch (err) {
    return Promise.reject(err)
  }
}

export function runExclusive(name, fn, { database = db } = {}) {
  if (runningJobs.has(name)) {
    console.warn(`[scheduler] ${name} skipped: previous run still in progress`)
    recordSchedulerEvent(database, { job: name, event: 'skipped', reason: 'previous-run-active' })
    return Promise.resolve({ skipped: true })
  }
  runningJobs.add(name)
  return asPromise(() => runJob(name, fn)).finally(() => runningJobs.delete(name))
}

export function isJobRunning(name) {
  return runningJobs.has(name)
}
