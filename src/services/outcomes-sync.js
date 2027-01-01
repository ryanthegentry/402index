import db from '../db.js'
import { runExclusive } from './job-lock.js'

export const OUTCOMES_SYNC_JOB_NAME = 'outcomes.sync'
export const OUTCOMES_WATERMARK_KEY = 'router_outcomes_since_seq'
export const DEFAULT_OUTCOMES_SYNC_INTERVAL_MS = 60_000
export const DEFAULT_OUTCOMES_SYNC_BATCH_LIMIT = 200
export const DEFAULT_INITIAL_DELAY_MS = 15_000
export const MAX_PAGES_PER_TICK = 10
export const FETCH_TIMEOUT_MS = 10_000

const MAX_TIMER_MS = 2_147_483_647
const MAX_BATCH_LIMIT = 500

function parsePositiveIntMs(raw, defaultValue) {
  if (raw === undefined || raw === null) return defaultValue
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return defaultValue
  const n = Number(trimmed)
  if (!Number.isInteger(n) || !Number.isFinite(n) || n <= 0 || n >= MAX_TIMER_MS) {
    return defaultValue
  }
  return n
}

function parseBatchLimit(raw, defaultValue = DEFAULT_OUTCOMES_SYNC_BATCH_LIMIT) {
  if (raw === undefined || raw === null) return defaultValue
  const trimmed = String(raw).trim()
  if (!/^\d+$/.test(trimmed)) return defaultValue
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n) || n < 1) return defaultValue
  return Math.min(MAX_BATCH_LIMIT, n)
}

function normalizeBaseUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  if (!trimmed) return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  return trimmed
}

export function readOutcomesSyncConfig(env = process.env) {
  const source = env || {}
  const baseUrl = normalizeBaseUrl(source.ROUTER_INTERNAL_URL)
  const secret = typeof source.ROUTER_INTERNAL_SECRET === 'string'
    ? source.ROUTER_INTERNAL_SECRET.trim()
    : ''
  const enabled = Boolean(baseUrl && secret.length > 0)

  return {
    enabled,
    baseUrl,
    secret,
    intervalMs: parsePositiveIntMs(source.OUTCOMES_SYNC_INTERVAL_MS, DEFAULT_OUTCOMES_SYNC_INTERVAL_MS),
    batchLimit: parseBatchLimit(source.OUTCOMES_SYNC_BATCH_LIMIT, DEFAULT_OUTCOMES_SYNC_BATCH_LIMIT),
  }
}

export function redactSecrets(input, secret = '') {
  const parts = []
  const seen = new Set()

  const collect = (val, depth = 0) => {
    if (val === undefined || val === null || depth > 5) return
    if (typeof val === 'object') {
      if (seen.has(val)) return
      seen.add(val)
      const msg = typeof val.message === 'string' ? val.message : String(val)
      if (msg) parts.push(msg)
      if (val.cause !== undefined) {
        collect(val.cause, depth + 1)
      }
      return
    }
    parts.push(String(val))
  }

  collect(input)
  let text = parts.join(' | ')

  const secretTokens = new Set()
  if (typeof secret === 'string' && secret.trim().length > 0) {
    const trimmed = secret.trim()
    secretTokens.add(secret)
    secretTokens.add(trimmed)
    try {
      secretTokens.add(encodeURIComponent(secret))
      secretTokens.add(encodeURIComponent(trimmed))
    } catch {
      // ignore invalid surrogate sequences
    }
  }
  for (const token of Array.from(secretTokens).sort((a, b) => b.length - a.length)) {
    if (token.length > 0) {
      text = text.split(token).join('[REDACTED]')
    }
  }

  // Redact URL userinfo (user:pass@ or user@ after ://)
  text = text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g, '$1[REDACTED]@')
  // Redact Zaprite webhook path tokens and checkout #access= fragments
  text = text.replace(/\/webhooks\/zaprite\/[^/\s?"'#]+/gi, '/webhooks/zaprite/[REDACTED]')
  text = text.replace(/#access=[^&\s"'<>]+/gi, '#access=[REDACTED]')
  // Redact Authorization headers and Bearer tokens
  text = text.replace(/(authorization\s*[:=]\s*)([^\r\n;]+)/gi, '$1[REDACTED]')
  text = text.replace(/(bearer\s+)([^\s,;'"`]+)/gi, '$1[REDACTED]')
  // Single-line, bounded output
  text = text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length > 500) {
    text = text.slice(0, 497) + '...'
  }
  return text
}

function readWatermark(database, secret) {
  const row = database.prepare('SELECT value FROM sync_state WHERE key = ?').get(OUTCOMES_WATERMARK_KEY)
  if (!row || row.value === undefined || row.value === null) return 0
  const raw = String(row.value).trim()
  if (!/^\d+$/.test(raw)) {
    console.warn(`[outcomes-sync] Corrupt ${OUTCOMES_WATERMARK_KEY} value (${redactSecrets(raw, secret)}); falling back to 0`)
    return 0
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    console.warn(`[outcomes-sync] Unsafe ${OUTCOMES_WATERMARK_KEY} value (${redactSecrets(raw, secret)}); falling back to 0`)
    return 0
  }
  return parsed
}

function isNullableString(val) {
  return val === null || val === undefined || typeof val === 'string'
}

function isNullableSafeInt(val) {
  return val === null || val === undefined || Number.isSafeInteger(val)
}

function isNullableFiniteNumber(val) {
  return val === null || val === undefined || (typeof val === 'number' && Number.isFinite(val))
}

function validateAndNormalizePayload(payload, currentSinceSeq) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Invalid outcomes payload: expected JSON object')
  }
  if (!Array.isArray(payload.outcomes)) {
    throw new Error('Invalid outcomes payload: outcomes must be an array')
  }
  if (typeof payload.has_more !== 'boolean') {
    throw new Error('Invalid outcomes payload: has_more must be a boolean')
  }
  if (!Number.isSafeInteger(payload.next_since_seq) || payload.next_since_seq < 0) {
    throw new Error('Invalid outcomes payload: next_since_seq must be a non-negative safe integer')
  }

  if (payload.outcomes.length === 0) {
    return { outcomes: [], nextSinceSeq: currentSinceSeq, hasMore: false }
  }

  if (payload.next_since_seq <= currentSinceSeq) {
    throw new Error(
      `Invalid outcomes payload: non-advancing next_since_seq (${payload.next_since_seq} <= ${currentSinceSeq})`
    )
  }

  const normalized = []
  let maxRowSeq = currentSinceSeq
  for (let i = 0; i < payload.outcomes.length; i++) {
    const row = payload.outcomes[i]
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Invalid outcome row at index ${i}: expected object`)
    }
    if (!Number.isSafeInteger(row.id) || row.id < 1) {
      throw new Error(`Invalid outcome row at index ${i}: id must be a positive safe integer`)
    }
    if (!Number.isSafeInteger(row.resolution_seq) || row.resolution_seq <= currentSinceSeq) {
      throw new Error(`Invalid outcome row at index ${i}: resolution_seq must advance past ${currentSinceSeq}`)
    }
    if (row.delivered !== 0 && row.delivered !== 1) {
      throw new Error(`Invalid outcome row at index ${i}: delivered must be 0 or 1`)
    }
    if (
      !isNullableString(row.service_id) ||
      !isNullableString(row.upstream) ||
      !isNullableString(row.rail) ||
      !isNullableString(row.network) ||
      !isNullableString(row.route) ||
      !isNullableString(row.failure_reason) ||
      !isNullableString(row.resolved_at) ||
      !isNullableString(row.app_referer) ||
      !isNullableString(row.app_title)
    ) {
      throw new Error(`Invalid outcome row at index ${i}: invalid string field`)
    }
    if (!isNullableSafeInt(row.latency_ms) || !isNullableSafeInt(row.settled_sats)) {
      throw new Error(`Invalid outcome row at index ${i}: invalid integer field`)
    }
    if (!isNullableFiniteNumber(row.charged_usd)) {
      throw new Error(`Invalid outcome row at index ${i}: invalid charged_usd field`)
    }
    const lossSats = row.loss_sats === null || row.loss_sats === undefined ? 0 : row.loss_sats
    if (!Number.isSafeInteger(lossSats) || lossSats < 0) {
      throw new Error(`Invalid outcome row at index ${i}: loss_sats must be a non-negative safe integer`)
    }

    if (row.resolution_seq > maxRowSeq) {
      maxRowSeq = row.resolution_seq
    }

    normalized.push({
      id: row.id,
      resolution_seq: row.resolution_seq,
      service_id: row.service_id ?? null,
      upstream: row.upstream ?? null,
      rail: row.rail ?? null,
      network: row.network ?? null,
      route: row.route ?? null,
      delivered: row.delivered,
      latency_ms: row.latency_ms ?? null,
      settled_sats: row.settled_sats ?? null,
      charged_usd: row.charged_usd ?? null,
      loss_sats: lossSats,
      failure_reason: row.failure_reason ?? null,
      resolved_at: row.resolved_at ?? null,
      app_referer: row.app_referer ?? null,
      app_title: row.app_title ?? null,
    })
  }

  if (payload.next_since_seq < maxRowSeq) {
    throw new Error(
      `Invalid outcomes payload: next_since_seq (${payload.next_since_seq}) < max row resolution_seq (${maxRowSeq})`
    )
  }

  return {
    outcomes: normalized,
    nextSinceSeq: payload.next_since_seq,
    hasMore: payload.has_more,
  }
}

export async function syncOutcomesOnce({
  env = process.env,
  database = db,
  fetchImpl = fetch,
  maxPages = MAX_PAGES_PER_TICK,
  timeoutMs = FETCH_TIMEOUT_MS,
} = {}) {
  const config = readOutcomesSyncConfig(env)
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: 'disabled', synced: 0, pages: 0 }
  }

  return runExclusive(
    OUTCOMES_SYNC_JOB_NAME,
    async () => {
      let sinceSeq = 0
      let pages = 0
      let synced = 0

      try {
        sinceSeq = readWatermark(database, config.secret)

        const upsertOutcome = database.prepare(`
          INSERT OR REPLACE INTO router_outcomes (
            id, resolution_seq, service_id, upstream, rail, network, route,
            delivered, latency_ms, settled_sats, charged_usd, loss_sats,
            failure_reason, resolved_at, app_referer, app_title, synced_at
          ) VALUES (
            @id, @resolution_seq, @service_id, @upstream, @rail, @network, @route,
            @delivered, @latency_ms, @settled_sats, @charged_usd, @loss_sats,
            @failure_reason, @resolved_at, @app_referer, @app_title, datetime('now')
          )
        `)
        const upsertWatermark = database.prepare(`
          INSERT INTO sync_state (key, value, updated_at)
          VALUES (?, ?, datetime('now'))
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')
        `)
        const commitPage = database.transaction((rows, nextSeq) => {
          for (const row of rows) {
            upsertOutcome.run(row)
          }
          upsertWatermark.run(OUTCOMES_WATERMARK_KEY, String(nextSeq))
        })

        for (let page = 0; page < maxPages; page++) {
          const url = `${config.baseUrl}/internal/outcomes?since_seq=${sinceSeq}&limit=${config.batchLimit}`
          const res = await fetchImpl(url, {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${config.secret}`,
              Accept: 'application/json',
            },
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
          })

          if (!res.ok) {
            let errBody = ''
            try {
              errBody = await res.text()
            } catch {
              // ignore body read error
            }
            throw new Error(`HTTP ${res.status}${errBody ? `: ${errBody}` : ''}`)
          }

          let rawPayload
          try {
            rawPayload = await res.json()
          } catch (err) {
            throw new Error(`Invalid JSON response from router: ${err?.message || err}`)
          }

          const validated = validateAndNormalizePayload(rawPayload, sinceSeq)
          pages += 1

          if (validated.outcomes.length === 0) {
            break
          }

          commitPage(validated.outcomes, validated.nextSinceSeq)
          synced += validated.outcomes.length
          sinceSeq = validated.nextSinceSeq

          if (!validated.hasMore) {
            break
          }

          if (page + 1 < maxPages) {
            await new Promise(resolve => setImmediate(resolve))
          }
        }

        return { ok: true, synced, pages, sinceSeq }
      } catch (err) {
        const sanitized = redactSecrets(err, config.secret)
        console.error(`[outcomes-sync] Sync failed: ${sanitized}`)
        return { ok: false, synced, pages, sinceSeq, error: sanitized }
      }
    },
    { database }
  )
}

let outcomesInitialTimer = null
let outcomesIntervalTimer = null
let outcomesGeneration = 0

export function stopOutcomesSyncScheduler() {
  outcomesGeneration += 1
  if (outcomesInitialTimer) {
    clearTimeout(outcomesInitialTimer)
    outcomesInitialTimer = null
  }
  if (outcomesIntervalTimer) {
    clearInterval(outcomesIntervalTimer)
    outcomesIntervalTimer = null
  }
}

export function startOutcomesSyncScheduler({
  env = process.env,
  database = db,
  fetchImpl = fetch,
  initialDelayMs = DEFAULT_INITIAL_DELAY_MS,
  tickFn = syncOutcomesOnce,
} = {}) {
  stopOutcomesSyncScheduler()
  const config = readOutcomesSyncConfig(env)
  if (!config.enabled) {
    return { started: false, reason: 'disabled' }
  }

  const delay = Number.isInteger(initialDelayMs) && initialDelayMs >= 0 && initialDelayMs < MAX_TIMER_MS
    ? initialDelayMs
    : DEFAULT_INITIAL_DELAY_MS
  const myGen = outcomesGeneration

  const runTick = () => {
    Promise.resolve()
      .then(() => tickFn({ env, database, fetchImpl }))
      .catch(err => console.error(`[outcomes-sync] Scheduled tick failed: ${redactSecrets(err, config.secret)}`))
  }

  outcomesInitialTimer = setTimeout(() => {
    outcomesInitialTimer = null
    if (myGen !== outcomesGeneration) return
    runTick()
    if (myGen !== outcomesGeneration) return
    outcomesIntervalTimer = setInterval(() => {
      if (myGen !== outcomesGeneration) return
      runTick()
    }, config.intervalMs)
    outcomesIntervalTimer.unref?.()
  }, delay)
  outcomesInitialTimer.unref?.()

  return {
    started: true,
    intervalMs: config.intervalMs,
    batchLimit: config.batchLimit,
    initialDelayMs: delay,
  }
}
