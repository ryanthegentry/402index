// Bazaar presence: which rows the live Bazaar listing still carries (2026-10-27).
//
// On 2026-10-27 the index held ~189k source=bazaar rows against an upstream total of ~85k: rows
// the listing had dropped were never removed. Every full catalog pass now stamps the rows it
// lists with the pass id (services.bazaar_seen_pass) and logs itself in bazaar_passes. When a
// complete pass ends:
//   - active bazaar rows it did not list get upstream_missing_since (a visible bucket)
//   - rows absent from the last RETIRE_AFTER complete passes become status='retired',
//     retired_batch='auto-pass-<id>'
// A pass is complete only if it listed at least 90% of the upstream total, so a truncated or
// rate-limited pass never counts against anyone. Retirement uses status, not provider_deleted:
// purgeSoftDeleted hard-deletes provider_deleted rows after 30 days. The upsert in bazaar.js
// clears all of this when a retired or missing row is listed again.
//
// Storage is one integer per row plus one row per pass. A presence table appending ~85k URLs a
// pass would add ~120 MB a day to a 4.6 GB volume.

import { notifyVecWorkerDeleteBatch } from '../services/vec-worker.js'

export const RETIRE_AFTER = 7
const COMPLETE_SHARE = 0.9
const CHUNK = 2000
const VEC_DELETE_CHUNK = 500
const defaultPause = () => new Promise(r => setImmediate(r))

function addColumn(database, sql) {
  try { database.exec(sql) } catch { /* column exists */ }
}

export function ensureBazaarPresenceSchema(database) {
  addColumn(database, 'ALTER TABLE services ADD COLUMN bazaar_seen_pass INTEGER')
  addColumn(database, 'ALTER TABLE services ADD COLUMN upstream_missing_since TEXT')
  addColumn(database, 'ALTER TABLE services ADD COLUMN retired_batch TEXT')
  addColumn(database, 'ALTER TABLE services ADD COLUMN retired_at TEXT')
  database.exec(`
    CREATE TABLE IF NOT EXISTS bazaar_passes (
      pass_id INTEGER PRIMARY KEY,
      completed_at TEXT NOT NULL DEFAULT (datetime('now')),
      upstream_total INTEGER NOT NULL,
      seen INTEGER NOT NULL,
      complete INTEGER NOT NULL,
      marked_missing INTEGER NOT NULL DEFAULT 0,
      retired INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_services_retired_batch ON services(retired_batch) WHERE retired_batch IS NOT NULL;
  `)
}

export function currentPassId(database) {
  const v = database.prepare("SELECT value FROM sync_state WHERE key = 'bazaar_pass_id'").get()?.value
  return parseInt(v) || 1
}

// Narrow UPDATEs in bounded transactions (journal_mode=delete: the journal grows with pages touched).
function chunkedUpdate(database, sql, params) {
  const stmt = database.prepare(`${sql} WHERE rowid IN (SELECT rowid FROM services WHERE ${params.where} LIMIT ${CHUNK})`)
  let total = 0
  for (;;) {
    const n = database.transaction(() => stmt.run(params.args).changes).immediate()
    total += n
    if (n < CHUNK) return total
  }
}

async function chunkedUpdateAsync(database, sql, params, { signal = null, heartbeat = null, pause = defaultPause } = {}) {
  const stmt = database.prepare(`${sql} WHERE rowid IN (SELECT rowid FROM services WHERE ${params.where} LIMIT ${CHUNK})`)
  let total = 0
  for (;;) {
    if (!database?.open || signal?.aborted) return { total, aborted: true }
    const n = database.transaction(() => stmt.run(params.args).changes).immediate()
    total += n
    heartbeat?.()
    if (n < CHUNK) return { total, aborted: false }
    await pause()
    if (!database?.open || signal?.aborted) return { total, aborted: true }
  }
}

/**
 * Remove retired rows' vectors from vec_service_embeddings in bounded transactions.
 * Checks sqlite_master directly so handles without sqlite-vec / the vec table are safe no-ops.
 */
export function pruneRetiredVectors(database, batch) {
  let hasVec = false
  try {
    hasVec = database.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'vec_service_embeddings'"
    ).get().c > 0
  } catch {
    return 0
  }
  if (!hasVec) return 0

  try {
    const ids = database.prepare('SELECT id FROM services WHERE retired_batch = ?').pluck().all(batch)
    if (ids.length === 0) return 0

    const del = database.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?')
    let deleted = 0
    for (let i = 0; i < ids.length; i += VEC_DELETE_CHUNK) {
      const slice = ids.slice(i, i + VEC_DELETE_CHUNK)
      deleted += database.transaction(chunk => chunk.reduce((acc, id) => acc + del.run(id).changes, 0)).immediate(slice)
      if (!database.inTransaction) {
        notifyVecWorkerDeleteBatch(database, slice)
      }
      try {
        if (database.pragma('freelist_count', { simple: true }) > 0) {
          database.pragma('incremental_vacuum(1000)')
        }
      } catch { /* ignore if not incremental */ }
    }
    return deleted
  } catch (err) {
    console.warn(`[bazaar-presence] pruneRetiredVectors failed for batch ${batch}: ${err.message}`)
    return 0
  }
}

/**
 * Cooperative async variant of pruneRetiredVectors: yields between bounded transactions,
 * checks database?.open && !signal?.aborted after every yield, and invokes heartbeat.
 */
export async function pruneRetiredVectorsAsync(database, batch, { signal = null, heartbeat = null, pause = defaultPause } = {}) {
  if (!database?.open || signal?.aborted) return { deleted: 0, aborted: true }

  let hasVec = false
  try {
    hasVec = database.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE name = 'vec_service_embeddings'"
    ).get().c > 0
  } catch {
    return { deleted: 0, aborted: false }
  }
  if (!hasVec) return { deleted: 0, aborted: false }

  try {
    const ids = database.prepare('SELECT id FROM services WHERE retired_batch = ?').pluck().all(batch)
    if (ids.length === 0) return { deleted: 0, aborted: false }

    const del = database.prepare('DELETE FROM vec_service_embeddings WHERE service_id = ?')
    const delBatch = database.transaction((chunk) => {
      let count = 0
      const deletedIds = []
      for (const id of chunk) {
        const changes = del.run(id).changes
        if (changes > 0) {
          count += changes
          deletedIds.push(id)
        }
      }
      return { count, deletedIds }
    })
    let deleted = 0
    for (let i = 0; i < ids.length; i += VEC_DELETE_CHUNK) {
      if (!database?.open || signal?.aborted) return { deleted, aborted: true }
      const slice = ids.slice(i, i + VEC_DELETE_CHUNK)
      const { count, deletedIds } = delBatch.immediate(slice)
      deleted += count
      if (deletedIds.length > 0 && !database.inTransaction) {
        notifyVecWorkerDeleteBatch(database, deletedIds)
      }
      try {
        if (database.pragma('freelist_count', { simple: true }) > 0) {
          database.pragma('incremental_vacuum(1000)')
        }
      } catch { /* ignore if not incremental */ }
      heartbeat?.()
      if (i + VEC_DELETE_CHUNK < ids.length) {
        await pause()
        if (!database?.open || signal?.aborted) return { deleted, aborted: true }
      }
    }
    return { deleted, aborted: false }
  } catch (err) {
    console.warn(`[bazaar-presence] pruneRetiredVectorsAsync failed for batch ${batch}: ${err.message}`)
    return { deleted: 0, aborted: false }
  }
}

/** Close the current pass synchronously (kept for backward compatibility). */
export function completePass(database, upstreamTotal) {
  const passId = currentPassId(database)
  const seen = database.prepare('SELECT COUNT(*) AS c FROM services WHERE bazaar_seen_pass = ?').get(passId).c
  const complete = upstreamTotal > 0 && seen >= upstreamTotal * COMPLETE_SHARE ? 1 : 0
  let markedMissing = 0, retired = 0, vecDeleted = 0

  if (complete) {
    const unverifiedBazaar = `source = 'bazaar' AND (status = 'active' OR status IS NULL) AND (domain_verified = 0 OR domain_verified IS NULL)`
    const absent = `${unverifiedBazaar} AND (bazaar_seen_pass IS NULL OR bazaar_seen_pass < @pass)`
    markedMissing = chunkedUpdate(database, "UPDATE services SET upstream_missing_since = datetime('now')",
      { where: `${absent} AND upstream_missing_since IS NULL`, args: { pass: passId } })

    // The RETIRE_AFTER-th most recent complete pass, counting this one. A row last seen before
    // it has been missing from every one of those passes.
    const horizon = database.prepare('SELECT pass_id FROM bazaar_passes WHERE complete = 1 ORDER BY pass_id DESC LIMIT 1 OFFSET ?')
      .get(RETIRE_AFTER - 2)?.pass_id
    if (horizon) {
      const batch = `auto-pass-${passId}`
      retired = chunkedUpdate(database, "UPDATE services SET status = 'retired', retired_batch = @batch, retired_at = datetime('now')",
        { where: `${unverifiedBazaar} AND (bazaar_seen_pass IS NULL OR bazaar_seen_pass < @horizon)`,
          args: { horizon, batch } })
      if (retired > 0) {
        vecDeleted = pruneRetiredVectors(database, batch)
      }
    }
  }

  database.prepare('INSERT INTO bazaar_passes (pass_id, upstream_total, seen, complete, marked_missing, retired) VALUES (?, ?, ?, ?, ?, ?)')
    .run(passId, upstreamTotal, seen, complete, markedMissing, retired)
  database.prepare(`INSERT INTO sync_state (key, value) VALUES ('bazaar_pass_id', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`).run(String(passId + 1))
  return { passId, upstreamTotal, seen, complete, markedMissing, retired, vecDeleted }
}

/**
 * Cooperative async variant of completePass: yields between bounded UPDATE/vec0-DELETE chunks,
 * checks database?.open && !signal?.aborted after every yield, invokes heartbeat between chunks,
 * and skips bazaar_passes / bazaar_pass_id finalization when aborted.
 */
export async function completePassAsync(database, upstreamTotal, { signal = null, heartbeat = null, pause = defaultPause } = {}) {
  if (!database?.open || signal?.aborted) {
    return { passId: null, upstreamTotal, seen: 0, complete: 0, markedMissing: 0, retired: 0, vecDeleted: 0, aborted: true }
  }

  const passId = currentPassId(database)
  const seen = database.prepare('SELECT COUNT(*) AS c FROM services WHERE bazaar_seen_pass = ?').get(passId).c
  const complete = upstreamTotal > 0 && seen >= upstreamTotal * COMPLETE_SHARE ? 1 : 0
  let markedMissing = 0, retired = 0, vecDeleted = 0

  if (complete) {
    const unverifiedBazaar = `source = 'bazaar' AND (status = 'active' OR status IS NULL) AND (domain_verified = 0 OR domain_verified IS NULL)`
    const absent = `${unverifiedBazaar} AND (bazaar_seen_pass IS NULL OR bazaar_seen_pass < @pass)`
    const missingRes = await chunkedUpdateAsync(
      database,
      "UPDATE services SET upstream_missing_since = datetime('now')",
      { where: `${absent} AND upstream_missing_since IS NULL`, args: { pass: passId } },
      { signal, heartbeat, pause },
    )
    markedMissing = missingRes.total
    if (missingRes.aborted || !database?.open || signal?.aborted) {
      return { passId, upstreamTotal, seen, complete, markedMissing, retired, vecDeleted, aborted: true }
    }

    const horizon = database.prepare('SELECT pass_id FROM bazaar_passes WHERE complete = 1 ORDER BY pass_id DESC LIMIT 1 OFFSET ?')
      .get(RETIRE_AFTER - 2)?.pass_id
    if (horizon) {
      const batch = `auto-pass-${passId}`
      const retireRes = await chunkedUpdateAsync(
        database,
        "UPDATE services SET status = 'retired', retired_batch = @batch, retired_at = datetime('now')",
        { where: `${unverifiedBazaar} AND (bazaar_seen_pass IS NULL OR bazaar_seen_pass < @horizon)`, args: { horizon, batch } },
        { signal, heartbeat, pause },
      )
      retired = retireRes.total
      if (retireRes.aborted || !database?.open || signal?.aborted) {
        return { passId, upstreamTotal, seen, complete, markedMissing, retired, vecDeleted, aborted: true }
      }
      if (retired > 0) {
        const vecRes = await pruneRetiredVectorsAsync(database, batch, { signal, heartbeat, pause })
        vecDeleted = vecRes.deleted
        if (vecRes.aborted || !database?.open || signal?.aborted) {
          return { passId, upstreamTotal, seen, complete, markedMissing, retired, vecDeleted, aborted: true }
        }
      }
    }
  }

  if (!database?.open || signal?.aborted) {
    return { passId, upstreamTotal, seen, complete, markedMissing, retired, vecDeleted, aborted: true }
  }

  database.prepare('INSERT INTO bazaar_passes (pass_id, upstream_total, seen, complete, marked_missing, retired) VALUES (?, ?, ?, ?, ?, ?)')
    .run(passId, upstreamTotal, seen, complete, markedMissing, retired)
  database.prepare(`INSERT INTO sync_state (key, value) VALUES ('bazaar_pass_id', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`).run(String(passId + 1))
  return { passId, upstreamTotal, seen, complete, markedMissing, retired, vecDeleted, aborted: false }
}

/** Latest completed pass + poller offset metadata (two PK/index lookups, no services scan). */
export function bazaarPassMeta(database) {
  const last = database.prepare('SELECT pass_id, completed_at, upstream_total, seen FROM bazaar_passes WHERE complete = 1 ORDER BY pass_id DESC LIMIT 1').get()
  // bazaar.js writes the offset after every page, so its updated_at is the last page processed.
  const offset = database.prepare("SELECT value, updated_at FROM sync_state WHERE key = 'bazaar_offset'").get()
  return {
    upstream_total: last?.upstream_total ?? null,
    last_complete_pass: last?.pass_id ?? null,
    last_complete_pass_at: last?.completed_at ?? null,
    last_page_processed_at: offset?.updated_at ?? null,
    offset: offset ? Number(offset.value) : null,
  }
}

/** Numbers for /api/v1/health. */
export function bazaarDrift(database) {
  return {
    ...bazaarPassMeta(database),
    upstream_missing: database.prepare("SELECT COUNT(*) AS c FROM services WHERE source = 'bazaar' AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL) AND upstream_missing_since IS NOT NULL").get().c,
    retired: database.prepare("SELECT COUNT(*) AS c FROM services WHERE status = 'retired'").get().c,
  }
}
