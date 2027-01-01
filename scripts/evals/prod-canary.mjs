#!/usr/bin/env node
/**
 * Deterministic L1 Production Canary for 402index.
 *
 * Zero-dependency Node 22 ESM CLI and exportable module implementing 15 binary
 * production checks, allowlist handling with expiry tracking, cross-run
 * hysteresis state persistence, Markdown summaries, and anti-spam GitHub filing.
 */

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_BASE_URL = 'https://402index.io'
export const DEFAULT_ROUTER_URL = 'https://router-production-efda.up.railway.app'
export const DEFAULT_ALLOWLIST_PATH = 'scripts/evals/allowlist.json'
export const DEFAULT_REPO = 'ryanthegentry/402index'
export const DEFAULT_PROBE_HOST_FALLBACK = 'www.l402apps.com'
export const DEFAULT_CONFIRM_RETRIES = 1
export const DEFAULT_CONFIRM_DELAY_MS = 45000
export const DEFAULT_P95_BUDGET_MS = 800
export const DEFAULT_TIMEOUT_MS = 8000
export const GITHUB_API_TIMEOUT_MS = 10000
export const MAX_CONCURRENCY = 4
export const MAX_GH_PAGES = 10
export const P2_TRACKER_ISSUE_NUMBER = 560

export const PII_DENYLIST_KEYS = new Set([
  'contact_email',
  'bazaar_seen_pass',
  'approval_reason',
  'provider_deleted',
  'deleted_at',
  'retired_batch',
])

const STABLECOIN_ASSETS = new Set(['usdc', 'usdt', 'usdc.e', 'ousd', 'pathusd'])
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const EVAL_FP_RE = /<!--\s*eval-fp:([^\s>]+)\s*-->/g
const EVAL_SHA_RE = /<!--\s*eval-sha:([^\s>]+)\s*-->/g
const HEALTH_GROUP_IDS = new Set([
  'L1:health-ok',
  'L1:health-backup-fresh',
  'L1:vec-worker-ready',
  'L1:graph-ready',
])

export const CHECK_DEFS = [
  { id: 'L1:health-ok', severity: 'P0' },
  { id: 'L1:health-backup-fresh', severity: 'P0' },
  { id: 'L1:router-health-ok', severity: 'P0' },
  { id: 'L1:vec-worker-ready', severity: 'P1' },
  { id: 'L1:graph-ready', severity: 'P1' },
  { id: 'L1:latency-slo-6-shapes', severity: 'P1' },
  { id: 'L1:hostname-fast-path', severity: 'P1' },
  { id: 'L1:services-id-pii-denylist', severity: 'P0' },
  { id: 'L1:openapi-admin-and-cache', severity: 'P0' },
  { id: 'L1:sort-reliability-order', severity: 'P1' },
  { id: 'L1:sort-price-order', severity: 'P1' },
  { id: 'L1:stablecoin-micro-usdc-sanity', severity: 'P1' },
  { id: 'L1:mcp-cors-preflight', severity: 'P1' },
  { id: 'L1:mcp-post-auth-or-handshake', severity: 'P1' },
  { id: 'L1:root-and-skill-available', severity: 'P0' },
]

export function usageText() {
  return `Usage: node scripts/evals/prod-canary.mjs [options]

Deterministic L1 production canary for 402index (15 checks).

Options:
  --base-url <url>          Primary 402index base URL (default: ${DEFAULT_BASE_URL})
  --router-url <url>        Router base URL (default: ${DEFAULT_ROUTER_URL})
  --allowlist <path>        Allowlist JSON path (default: ${DEFAULT_ALLOWLIST_PATH})
  --state-file <path>       Hysteresis state JSON file path (optional)
  --summary-file <path>     Write Markdown summary to path (e.g. $GITHUB_STEP_SUMMARY)
  --repo <owner/repo>       GitHub repo for issue filing (default: $GITHUB_REPOSITORY or ${DEFAULT_REPO})
  --confirm-retries <n>     Confirmation retry rounds on failure (default: ${DEFAULT_CONFIRM_RETRIES})
  --confirm-delay-ms <ms>   Delay before each confirmation retry round (default: ${DEFAULT_CONFIRM_DELAY_MS})
  --p95-budget-ms <ms>      p95 latency SLO budget in ms (default: ${DEFAULT_P95_BUDGET_MS})
  --timeout-ms <ms>         Per-request probe timeout in ms (default: ${DEFAULT_TIMEOUT_MS})
  --probe-host <hostname>   Override dynamically derived probe hostname
  --json                    Emit full JSON report to stdout
  --file-issues             Enable anti-spam GitHub issue/comment filing (off by default)
  --help                    Show this help message

Exit codes:
  0  All non-allowlisted P0/P1 checks pass (P2 findings also exit 0)
  1  No non-allowlisted P0 failure; one or more non-allowlisted P1 failures
  2  One or more non-allowlisted P0 failures (or CLI usage error)
`
}

function stripTrailingSlash(url) {
  return String(url).replace(/\/+$/, '')
}

function parseNonNegInt(raw, flagName) {
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid integer value for ${flagName}: ${raw}`)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid integer value for ${flagName}: ${raw}`)
  }
  return n
}

function parsePosInt(raw, flagName) {
  const n = parseNonNegInt(raw, flagName)
  if (n <= 0) {
    throw new Error(`${flagName} must be > 0, got: ${raw}`)
  }
  return n
}

export function parseArgs(argv, env = process.env) {
  const opts = {
    baseUrl: DEFAULT_BASE_URL,
    routerUrl: DEFAULT_ROUTER_URL,
    allowlistPath: DEFAULT_ALLOWLIST_PATH,
    stateFile: null,
    summaryFile: null,
    repo: env.GITHUB_REPOSITORY || DEFAULT_REPO,
    confirmRetries: DEFAULT_CONFIRM_RETRIES,
    confirmDelayMs: DEFAULT_CONFIRM_DELAY_MS,
    p95BudgetMs: DEFAULT_P95_BUDGET_MS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    probeHost: null,
    json: false,
    fileIssues: false,
    help: false,
  }

  const nextVal = (i, flag) => {
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`)
    }
    return argv[i + 1]
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--base-url':
        opts.baseUrl = stripTrailingSlash(nextVal(i, arg))
        i++
        break
      case '--router-url':
        opts.routerUrl = stripTrailingSlash(nextVal(i, arg))
        i++
        break
      case '--allowlist':
        opts.allowlistPath = nextVal(i, arg)
        i++
        break
      case '--state-file':
        opts.stateFile = nextVal(i, arg)
        i++
        break
      case '--summary-file':
        opts.summaryFile = nextVal(i, arg)
        i++
        break
      case '--repo':
        opts.repo = nextVal(i, arg)
        i++
        break
      case '--confirm-retries':
        opts.confirmRetries = parseNonNegInt(nextVal(i, arg), arg)
        i++
        break
      case '--confirm-delay-ms':
        opts.confirmDelayMs = parseNonNegInt(nextVal(i, arg), arg)
        i++
        break
      case '--p95-budget-ms':
        opts.p95BudgetMs = parsePosInt(nextVal(i, arg), arg)
        i++
        break
      case '--timeout-ms':
        opts.timeoutMs = parsePosInt(nextVal(i, arg), arg)
        i++
        break
      case '--probe-host':
        opts.probeHost = nextVal(i, arg).trim().toLowerCase() || null
        i++
        break
      case '--json':
        opts.json = true
        break
      case '--file-issues':
        opts.fileIssues = true
        break
      case '--help':
      case '-h':
        opts.help = true
        break
      default:
        throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return opts
}

function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val)
}

function getHeader(headers, name) {
  if (!headers) return null
  if (typeof headers.get === 'function') {
    return headers.get(name)
  }
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return null
}

function sanitizeErrorMessage(err) {
  const msg = err && typeof err.message === 'string' ? err.message : String(err)
  return msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`))
  }, timeoutMs)
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal })
    return res
  } finally {
    clearTimeout(timer)
  }
}

async function fetchJsonSafe(fetchImpl, url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  try {
    const res = await fetchWithTimeout(fetchImpl, url, init, timeoutMs)
    const text = await res.text()
    let json = null
    let parseError = null
    try {
      json = JSON.parse(text)
    } catch (e) {
      parseError = sanitizeErrorMessage(e)
    }
    return {
      ok: true,
      status: res.status,
      headers: res.headers,
      text,
      json,
      parseError,
      error: null,
    }
  } catch (err) {
    return {
      ok: false,
      status: null,
      headers: null,
      text: null,
      json: null,
      parseError: null,
      error: sanitizeErrorMessage(err),
    }
  }
}

async function fetchTextSafe(fetchImpl, url, init = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  try {
    const res = await fetchWithTimeout(fetchImpl, url, init, timeoutMs)
    const text = await res.text()
    return {
      ok: true,
      status: res.status,
      headers: res.headers,
      text,
      error: null,
    }
  } catch (err) {
    return {
      ok: false,
      status: null,
      headers: null,
      text: null,
      error: sanitizeErrorMessage(err),
    }
  }
}

export function nearestRankP95(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const idx = Math.max(0, Math.ceil(0.95 * sorted.length) - 1)
  return sorted[idx]
}

export function findLeakedPiiKeys(payload) {
  const leaked = new Set()
  const seen = new WeakSet()

  const walk = (node) => {
    if (node === null || typeof node !== 'object') return
    if (seen.has(node)) return
    seen.add(node)

    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item)
      }
      return
    }

    for (const key of Object.keys(node)) {
      if (PII_DENYLIST_KEYS.has(key) || /^janitor_/.test(key)) {
        leaked.add(key)
      }
      walk(node[key])
    }
  }

  walk(payload)
  return [...leaked].sort()
}

function validatePublicBackupStatus(backup) {
  if (!isPlainObject(backup) || backup.enabled !== true) {
    return { ok: true, detail: 'backup disabled or not reported as enabled' }
  }
  const issues = []
  if (backup.stale === true) issues.push('backup.stale=true')
  if (
    typeof backup.age_hours !== 'number' ||
    !Number.isFinite(backup.age_hours) ||
    backup.age_hours < 0 ||
    backup.age_hours > 36
  ) {
    issues.push(`backup.age_hours invalid (${String(backup.age_hours)})`)
  }
  if (typeof backup.last_success_at !== 'string' || backup.last_success_at.length === 0) {
    issues.push('backup.last_success_at missing/empty')
  }
  if (backup.consecutive_failures !== 0) {
    issues.push(`backup.consecutive_failures=${String(backup.consecutive_failures)}`)
  }
  if (backup.last_verify_ok !== true && backup.last_verify_ok !== null) {
    issues.push(`backup.last_verify_ok=${String(backup.last_verify_ok)}`)
  }
  if (issues.length > 0) {
    return { ok: false, detail: issues.join('; ') }
  }
  return { ok: true, detail: `backup fresh (age_hours=${backup.age_hours})` }
}

function extractDeploySha(healthResp) {
  if (!healthResp || !healthResp.ok || healthResp.status !== 200) return null
  const candidates = [
    healthResp.json?.build_sha,
    healthResp.json?.commit_sha,
    healthResp.json?.git_sha,
    getHeader(healthResp.headers, 'x-402index-build-sha'),
  ]
  for (const cand of candidates) {
    if (typeof cand === 'string') {
      const trimmed = cand.trim()
      if (trimmed.length > 0 && /^[A-Za-z0-9._-]+$/.test(trimmed)) {
        return trimmed
      }
    }
  }
  return null
}

function evaluateHealthOk(healthResp) {
  if (!healthResp.ok) return { passed: false, detail: `request failed: ${healthResp.error}` }
  if (healthResp.status !== 200) return { passed: false, detail: `HTTP ${healthResp.status}` }
  if (!isPlainObject(healthResp.json)) return { passed: false, detail: `invalid JSON: ${healthResp.parseError || 'non-object'}` }
  const h = healthResp.json
  const errs = []
  if (h.status !== 'ok') errs.push(`status=${String(h.status)}`)
  if (typeof h.total_endpoints !== 'number' || h.total_endpoints <= 0) {
    errs.push(`total_endpoints=${String(h.total_endpoints)}`)
  }
  if (h.vec_available !== true) errs.push(`vec_available=${String(h.vec_available)}`)
  if (errs.length > 0) return { passed: false, detail: errs.join('; ') }
  return { passed: true, detail: `ok (total_endpoints=${h.total_endpoints}, vec_available=true)` }
}

function evaluateHealthBackupFresh(healthResp) {
  if (!healthResp.ok) return { passed: false, detail: `health request failed: ${healthResp.error}` }
  if (healthResp.status !== 200) return { passed: false, detail: `health HTTP ${healthResp.status}` }
  if (!isPlainObject(healthResp.json)) return { passed: false, detail: `health invalid JSON` }
  const res = validatePublicBackupStatus(healthResp.json.backup)
  return { passed: res.ok, detail: res.detail }
}

function evaluateVecWorkerReady(healthResp) {
  if (!healthResp.ok) return { passed: false, detail: `health request failed: ${healthResp.error}` }
  if (healthResp.status !== 200) return { passed: false, detail: `health HTTP ${healthResp.status}` }
  if (!isPlainObject(healthResp.json)) return { passed: false, detail: `health invalid JSON` }
  const h = healthResp.json
  if (h.vec_worker?.enabled !== true) {
    return { passed: true, detail: 'vec_worker disabled' }
  }
  const errs = []
  if (h.vec_worker.ready !== true) errs.push(`vec_worker.ready=${String(h.vec_worker.ready)}`)
  if (typeof h.vec_worker.count !== 'number' || h.vec_worker.count <= 0) {
    errs.push(`vec_worker.count=${String(h.vec_worker.count)}`)
  }
  if (h.vec_circuit?.state === 'open') errs.push('vec_circuit.state=open')
  if (errs.length > 0) return { passed: false, detail: errs.join('; ') }
  return { passed: true, detail: `vec_worker ready (count=${h.vec_worker.count})` }
}

function evaluateGraphReady(healthResp) {
  if (!healthResp.ok) return { passed: false, detail: `health request failed: ${healthResp.error}` }
  if (healthResp.status !== 200) return { passed: false, detail: `health HTTP ${healthResp.status}` }
  if (!isPlainObject(healthResp.json)) return { passed: false, detail: `health invalid JSON` }
  const h = healthResp.json
  if (h.graph?.enabled !== true) {
    return { passed: true, detail: 'graph disabled' }
  }
  if (h.graph.ready !== true) {
    return { passed: false, detail: `graph.ready=${String(h.graph.ready)}` }
  }
  return { passed: true, detail: 'graph ready' }
}

async function runRouterHealthCheck({ routerUrl, fetchImpl, timeoutMs }) {
  const resp = await fetchJsonSafe(fetchImpl, `${routerUrl}/health`, {}, timeoutMs)
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  if (resp.status !== 200) return { passed: false, detail: `HTTP ${resp.status}` }
  if (!isPlainObject(resp.json)) return { passed: false, detail: `invalid JSON: ${resp.parseError || 'non-object'}` }
  if (resp.json.status !== 'ok') return { passed: false, detail: `status=${String(resp.json.status)}` }
  const backupRes = validatePublicBackupStatus(resp.json.backup)
  if (!backupRes.ok) return { passed: false, detail: backupRes.detail }
  return { passed: true, detail: `router ok (${backupRes.detail})` }
}

async function deriveProbeHost({ baseUrl, probeHostOverride, fetchImpl, timeoutMs }) {
  if (probeHostOverride) return probeHostOverride
  const resp = await fetchJsonSafe(fetchImpl, `${baseUrl}/api/v1/services?limit=1`, {}, timeoutMs)
  if (resp.ok && resp.status === 200 && isPlainObject(resp.json) && Array.isArray(resp.json.services)) {
    const firstUrl = resp.json.services[0]?.url
    if (typeof firstUrl === 'string' && firstUrl.length > 0) {
      try {
        const host = new URL(firstUrl).hostname.toLowerCase()
        if (host) return host
      } catch {}
    }
  }
  return DEFAULT_PROBE_HOST_FALLBACK
}

async function runLatencySloCheck({ baseUrl, probeHost, p95BudgetMs, fetchImpl, nowFn, timeoutMs }) {
  // 1 untimed warmup GET /api/v1/health
  await fetchTextSafe(fetchImpl, `${baseUrl}/api/v1/health`, {}, timeoutMs)

  const shapes = [
    { name: 'health', url: `${baseUrl}/api/v1/health`, semantic: false },
    { name: 'services-default', url: `${baseUrl}/api/v1/services?limit=20`, semantic: false },
    { name: 'services-filtered', url: `${baseUrl}/api/v1/services?category=ai&protocol=x402&limit=20`, semantic: false },
    { name: 'services-host', url: `${baseUrl}/api/v1/services?q=${encodeURIComponent(probeHost)}&limit=5`, semantic: false },
    { name: 'services-semantic', url: `${baseUrl}/api/v1/services?q=weather+forecast+api&limit=5`, semantic: true },
    { name: 'opportunities', url: `${baseUrl}/api/v1/opportunities`, semantic: false },
  ]

  const latencies = []
  const errors = []

  for (const shape of shapes) {
    const t0 = nowFn()
    const resp = await fetchTextSafe(fetchImpl, shape.url, {}, timeoutMs)
    const elapsed = Math.max(0, nowFn() - t0)
    latencies.push(elapsed)

    if (!resp.ok) {
      errors.push(`${shape.name}: ${resp.error}`)
      continue
    }
    if (resp.status !== 200) {
      errors.push(`${shape.name}: HTTP ${resp.status}`)
    }
    if (shape.semantic) {
      const degraded = getHeader(resp.headers, 'x-402index-search-degraded')
      if (degraded && degraded.trim().length > 0) {
        errors.push(`semantic search degraded (${degraded.trim()})`)
      }
    }
  }

  const p95 = nearestRankP95(latencies)
  if (p95 !== null && p95 > p95BudgetMs) {
    errors.push(`p95=${p95}ms exceeds budget ${p95BudgetMs}ms`)
  }
  if (errors.length > 0) {
    return { passed: false, detail: errors.join('; ') }
  }
  return { passed: true, detail: `p95=${p95}ms <= ${p95BudgetMs}ms` }
}

async function runHostnameFastPathCheck({ baseUrl, probeHost, fetchImpl, timeoutMs }) {
  const url = `${baseUrl}/api/v1/services?q=${encodeURIComponent(probeHost)}&limit=5`
  const resp = await fetchJsonSafe(fetchImpl, url, {}, timeoutMs)
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  if (resp.status !== 200) return { passed: false, detail: `HTTP ${resp.status}` }
  if (!isPlainObject(resp.json)) return { passed: false, detail: 'invalid JSON' }
  const errs = []
  if (typeof resp.json.total !== 'number' || resp.json.total < 1) {
    errs.push(`total=${String(resp.json.total)} (< 1)`)
  }
  const degraded = getHeader(resp.headers, 'x-402index-search-degraded')
  if (degraded && degraded.trim().length > 0) {
    errs.push(`X-402index-Search-Degraded=${degraded.trim()}`)
  }
  if (errs.length > 0) return { passed: false, detail: errs.join('; ') }
  return { passed: true, detail: `host=${probeHost} total=${resp.json.total}` }
}

async function runPiiDenylistCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const listResp = await fetchJsonSafe(fetchImpl, `${baseUrl}/api/v1/services?limit=1`, {}, timeoutMs)
  if (!listResp.ok) return { passed: false, detail: `list request failed: ${listResp.error}` }
  if (listResp.status !== 200) return { passed: false, detail: `list HTTP ${listResp.status}` }
  if (!isPlainObject(listResp.json) || !Array.isArray(listResp.json.services) || listResp.json.services.length === 0) {
    return { passed: false, detail: 'empty or invalid services list' }
  }
  const firstId = listResp.json.services[0]?.id
  if (typeof firstId !== 'string' || firstId.trim().length === 0) {
    return { passed: false, detail: 'missing non-empty services[0].id' }
  }

  const detailResp = await fetchJsonSafe(
    fetchImpl,
    `${baseUrl}/api/v1/services/${encodeURIComponent(firstId)}`,
    {},
    timeoutMs,
  )
  if (!detailResp.ok) return { passed: false, detail: `detail request failed: ${detailResp.error}` }
  if (detailResp.status !== 200) return { passed: false, detail: `detail HTTP ${detailResp.status}` }
  if (!isPlainObject(detailResp.json)) return { passed: false, detail: 'detail returned non-object JSON' }

  const leaked = new Set([
    ...findLeakedPiiKeys(listResp.json),
    ...findLeakedPiiKeys(detailResp.json),
  ])
  if (leaked.size > 0) {
    const keys = [...leaked].sort()
    return { passed: false, detail: `Leaked denylisted keys: ${keys.join(', ')}` }
  }
  return { passed: true, detail: 'zero denylisted keys in list & detail payloads' }
}

async function runOpenapiCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const resp = await fetchJsonSafe(fetchImpl, `${baseUrl}/api/v1/openapi.json`, {}, timeoutMs)
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  if (resp.status !== 200) return { passed: false, detail: `HTTP ${resp.status}` }
  if (!isPlainObject(resp.json) || !isPlainObject(resp.json.paths)) {
    return { passed: false, detail: 'missing plain object paths in OpenAPI JSON' }
  }

  const errs = []
  const adminPaths = Object.keys(resp.json.paths).filter(p => /^\/api\/v1\/admin(?:\/|$)/i.test(p))
  if (adminPaths.length > 0) {
    errs.push(`exposed admin paths (${adminPaths.length}): ${adminPaths.slice(0, 5).join(', ')}`)
  }

  const cc = getHeader(resp.headers, 'cache-control') || ''
  const m = cc.match(/\bmax-age=(\d+)\b/i)
  if (!m) {
    errs.push(`Cache-Control missing numeric max-age (${cc || 'absent'})`)
  } else {
    const maxAge = Number(m[1])
    if (!Number.isFinite(maxAge) || maxAge < 0 || maxAge > 300) {
      errs.push(`Cache-Control max-age=${maxAge} out of [0, 300]`)
    }
  }

  if (errs.length > 0) return { passed: false, detail: errs.join('; ') }
  return { passed: true, detail: `0 admin paths, max-age=${m[1]}` }
}

async function runSortReliabilityCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const url = `${baseUrl}/api/v1/services?protocol=x402&health=healthy&sort=reliability&limit=10`
  const resp = await fetchJsonSafe(fetchImpl, url, {}, timeoutMs)
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  if (resp.status !== 200) return { passed: false, detail: `HTTP ${resp.status}` }
  if (!isPlainObject(resp.json) || !Array.isArray(resp.json.services) || resp.json.services.length === 0) {
    return { passed: false, detail: 'empty or invalid services array' }
  }

  const services = resp.json.services
  const first = services[0]?.reliability_score
  if (typeof first !== 'number' || !Number.isFinite(first)) {
    return { passed: false, detail: `services[0].reliability_score not finite number (${String(first)})` }
  }

  let sawNull = false
  let prev = Infinity
  for (let i = 0; i < services.length; i++) {
    const score = services[i]?.reliability_score
    if (score === null || score === undefined) {
      sawNull = true
      continue
    }
    if (sawNull) {
      return { passed: false, detail: `non-null reliability_score at index ${i} after null` }
    }
    if (typeof score !== 'number' || !Number.isFinite(score)) {
      return { passed: false, detail: `non-finite reliability_score at index ${i}` }
    }
    if (score > prev) {
      return { passed: false, detail: `reliability_score increased at index ${i} (${prev} -> ${score})` }
    }
    prev = score
  }

  return { passed: true, detail: `checked ${services.length} services (DESC NULLS LAST)` }
}

async function runSortPriceCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const url = `${baseUrl}/api/v1/services?protocol=x402&health=healthy&sort=price&limit=10`
  const resp = await fetchJsonSafe(fetchImpl, url, {}, timeoutMs)
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  if (resp.status !== 200) return { passed: false, detail: `HTTP ${resp.status}` }
  if (!isPlainObject(resp.json) || !Array.isArray(resp.json.services) || resp.json.services.length === 0) {
    return { passed: false, detail: 'empty or invalid services array' }
  }

  const services = resp.json.services
  let sawNull = false
  let prev = -Infinity
  for (let i = 0; i < services.length; i++) {
    const price = services[i]?.price_usd
    if (price === null || price === undefined) {
      sawNull = true
      continue
    }
    if (sawNull) {
      return { passed: false, detail: `non-null price_usd at index ${i} after null` }
    }
    if (typeof price !== 'number' || !Number.isFinite(price)) {
      return { passed: false, detail: `non-finite price_usd at index ${i}` }
    }
    if (price < prev) {
      return { passed: false, detail: `price_usd decreased at index ${i} (${prev} -> ${price})` }
    }
    prev = price
  }

  return { passed: true, detail: `checked ${services.length} services (ASC NULLS LAST)` }
}

async function runStablecoinSanityCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const urls = [
    `${baseUrl}/api/v1/services?protocol=mpp&health=healthy&limit=20`,
    `${baseUrl}/api/v1/services?protocol=x402&health=healthy&limit=20`,
  ]
  const responses = await Promise.all(urls.map(u => fetchJsonSafe(fetchImpl, u, {}, timeoutMs)))
  const violations = []

  for (let idx = 0; idx < responses.length; idx++) {
    const resp = responses[idx]
    if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
    if (resp.status !== 200) return { passed: false, detail: `HTTP ${resp.status}` }
    if (!isPlainObject(resp.json) || !Array.isArray(resp.json.services)) {
      return { passed: false, detail: 'invalid services array' }
    }
    for (const svc of resp.json.services) {
      const asset = typeof svc.payment_asset === 'string' ? svc.payment_asset.trim().toLowerCase() : null
      const net = typeof svc.payment_network === 'string' ? svc.payment_network.trim().toLowerCase() : null
      const isStablecoin =
        (asset !== null && STABLECOIN_ASSETS.has(asset)) ||
        (svc.payment_asset == null && net === 'tempo')
      if (isStablecoin && typeof svc.price_usd === 'number' && Number.isInteger(svc.price_usd) && svc.price_usd >= 100) {
        violations.push(`${svc.id || 'unknown'}(${svc.protocol || '?'}:${svc.price_usd})`)
      }
    }
  }

  if (violations.length > 0) {
    return { passed: false, detail: `unscaled stablecoin price_usd: ${violations.slice(0, 10).join(', ')}` }
  }
  return { passed: true, detail: 'no unscaled integer >= 100 stablecoin prices' }
}

async function runMcpCorsPreflightCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const resp = await fetchTextSafe(
    fetchImpl,
    `${baseUrl}/mcp`,
    {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://402index.io',
        'Access-Control-Request-Method': 'POST',
      },
    },
    timeoutMs,
  )
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  if (resp.status !== 200 && resp.status !== 204) {
    return { passed: false, detail: `HTTP ${resp.status} (expected 200 or 204)` }
  }
  const acao = getHeader(resp.headers, 'access-control-allow-origin')
  const acam = getHeader(resp.headers, 'access-control-allow-methods')
  const errs = []
  if (!acao || !acao.trim()) errs.push('missing Access-Control-Allow-Origin')
  if (!acam || !acam.trim()) errs.push('missing Access-Control-Allow-Methods')
  if (errs.length > 0) return { passed: false, detail: errs.join('; ') }
  return { passed: true, detail: `HTTP ${resp.status} ACAO=${acao.trim()}` }
}

function isHtmlPayload(contentType, bodyText) {
  if (contentType && /text\/html/i.test(contentType)) return true
  const trimmed = (bodyText || '').trimStart().toLowerCase()
  return trimmed.startsWith('<!doctype html') || trimmed.startsWith('<html')
}

function isValidJsonRpc20(bodyText, contentType) {
  const trimmed = (bodyText || '').trim()
  if (!trimmed) return false
  const tryParseJsonRpc = (raw) => {
    try {
      const obj = JSON.parse(raw)
      return isPlainObject(obj) && obj.jsonrpc === '2.0'
    } catch {
      return false
    }
  }

  if (tryParseJsonRpc(trimmed)) return true

  if ((contentType && /text\/event-stream/i.test(contentType)) || /^data:/m.test(trimmed)) {
    const lines = trimmed.split(/\r?\n/)
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (tryParseJsonRpc(payload)) return true
      }
    }
  }
  return false
}

async function runMcpPostCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const resp = await fetchTextSafe(
    fetchImpl,
    `${baseUrl}/mcp`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    },
    timeoutMs,
  )
  if (!resp.ok) return { passed: false, detail: `request failed: ${resp.error}` }
  const contentType = getHeader(resp.headers, 'content-type') || ''
  if (isHtmlPayload(contentType, resp.text)) {
    return { passed: false, detail: `HTTP ${resp.status} returned HTML body` }
  }
  if (resp.status === 200) {
    if (isValidJsonRpc20(resp.text, contentType)) {
      return { passed: true, detail: 'HTTP 200 valid JSON-RPC 2.0 response' }
    }
    return { passed: false, detail: 'HTTP 200 body is not valid JSON-RPC 2.0' }
  }
  if (resp.status === 401) {
    const wwwAuth = getHeader(resp.headers, 'www-authenticate') || ''
    if (/\bBearer\b/i.test(wwwAuth) && /resource_metadata=/i.test(wwwAuth)) {
      return { passed: true, detail: 'HTTP 401 with RFC 9728 Bearer resource_metadata' }
    }
    return { passed: false, detail: `HTTP 401 missing Bearer/resource_metadata WWW-Authenticate` }
  }
  return { passed: false, detail: `unexpected HTTP ${resp.status}` }
}

async function runRootAndSkillCheck({ baseUrl, fetchImpl, timeoutMs }) {
  const [rootResp, skillResp] = await Promise.all([
    fetchTextSafe(fetchImpl, `${baseUrl}/`, {}, timeoutMs),
    fetchTextSafe(fetchImpl, `${baseUrl}/SKILL.md`, {}, timeoutMs),
  ])
  const errs = []
  if (!rootResp.ok) errs.push(`/ failed: ${rootResp.error}`)
  else if (rootResp.status !== 200) errs.push(`/ HTTP ${rootResp.status}`)
  else if (!rootResp.text || rootResp.text.trim().length === 0) errs.push('/ empty body')

  if (!skillResp.ok) errs.push(`/SKILL.md failed: ${skillResp.error}`)
  else if (skillResp.status !== 200) errs.push(`/SKILL.md HTTP ${skillResp.status}`)
  else if (!skillResp.text || skillResp.text.trim().length === 0) errs.push('/SKILL.md empty body')

  if (errs.length > 0) return { passed: false, detail: errs.join('; ') }
  return { passed: true, detail: '/ and /SKILL.md returned 200 non-empty' }
}

async function runWithConcurrency(tasks, limit = MAX_CONCURRENCY) {
  const results = new Array(tasks.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const idx = cursor++
      results[idx] = await tasks[idx]()
    }
  })
  await Promise.all(workers)
  return results
}

export function evaluateAllowlist(entries, todayUtcDate) {
  if (!Array.isArray(entries)) {
    throw new Error('Allowlist must be a JSON array')
  }
  const activeMap = new Map()
  const expiredEntries = []

  for (const entry of entries) {
    if (!isPlainObject(entry)) {
      throw new Error('Allowlist entry must be an object')
    }
    const { fingerprint, reason, review_by: reviewBy } = entry
    if (typeof fingerprint !== 'string' || !fingerprint.startsWith('L1:')) {
      throw new Error(`Invalid allowlist fingerprint: ${String(fingerprint)}`)
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new Error(`Invalid allowlist reason for ${fingerprint}`)
    }
    if (typeof reviewBy !== 'string' || !DATE_RE.test(reviewBy)) {
      throw new Error(`Invalid allowlist review_by date for ${fingerprint}: ${String(reviewBy)}`)
    }
    if (todayUtcDate <= reviewBy) {
      activeMap.set(fingerprint, entry)
    } else {
      expiredEntries.push(entry)
    }
  }

  return { activeMap, expiredEntries }
}

export function applyHysteresis(checks, p2Findings, prevState, { hasStateFile, confirmRetries, nowIso }) {
  const prevStreaks = isPlainObject(prevState?.streaks) ? prevState.streaks : {}
  const nextStreaks = {}
  const confirmedChecks = []
  const confirmedP2Findings = []

  for (const check of checks) {
    const prevCount = Number.isInteger(prevStreaks[check.id]?.consecutive_failures)
      ? prevStreaks[check.id].consecutive_failures
      : 0

    if (check.status === 'fail') {
      const nextCount = prevCount + 1
      const confirmed = hasStateFile
        ? nextCount >= 2
        : (confirmRetries >= 1 && check.failedRetry === true)
      check.consecutive_failures = nextCount
      check.confirmed = confirmed
      nextStreaks[check.id] = {
        consecutive_failures: nextCount,
        last_status: 'fail',
        last_seen_at: nowIso,
      }
      if (confirmed) confirmedChecks.push(check)
    } else {
      check.consecutive_failures = 0
      check.confirmed = false
      nextStreaks[check.id] = {
        consecutive_failures: 0,
        last_status: check.status,
        last_seen_at: nowIso,
      }
    }
  }

  const activeP2Ids = new Set()
  for (const finding of p2Findings) {
    activeP2Ids.add(finding.id)
    const prevCount = Number.isInteger(prevStreaks[finding.id]?.consecutive_failures)
      ? prevStreaks[finding.id].consecutive_failures
      : 0
    const nextCount = prevCount + 1
    const confirmed = hasStateFile ? nextCount >= 2 : confirmRetries >= 1
    finding.consecutive_failures = nextCount
    finding.confirmed = confirmed
    nextStreaks[finding.id] = {
      consecutive_failures: nextCount,
      last_status: 'fail',
      last_seen_at: nowIso,
    }
    if (confirmed) confirmedP2Findings.push(finding)
  }

  // Reset any previously tracked expired-allowlist entries that are no longer expired
  for (const key of Object.keys(prevStreaks)) {
    if (key.startsWith('L1:allowlist-expired:') && !activeP2Ids.has(key)) {
      nextStreaks[key] = {
        consecutive_failures: 0,
        last_status: 'pass',
        last_seen_at: nowIso,
      }
    }
  }

  const nextState = {
    version: 1,
    updated_at: nowIso,
    streaks: nextStreaks,
  }

  return { nextState, confirmedChecks, confirmedP2Findings }
}

function extractFingerprintsFromText(text) {
  const fps = new Set()
  if (typeof text !== 'string' || text.length === 0) return fps
  for (const m of text.matchAll(EVAL_FP_RE)) {
    fps.add(m[1])
  }
  return fps
}

function extractShasFromText(text) {
  const shas = new Set()
  if (typeof text !== 'string' || text.length === 0) return shas
  for (const m of text.matchAll(EVAL_SHA_RE)) {
    shas.add(m[1])
  }
  return shas
}

function hasLabel(issue, labelName) {
  if (!Array.isArray(issue?.labels)) return false
  return issue.labels.some(l => (typeof l === 'string' ? l : l?.name) === labelName)
}

export function planIssueFiling({
  confirmedChecks,
  confirmedP2Findings,
  openItems,
  closedItems,
  trackerIssueBody,
  trackerComments,
  deploySha,
  nowMs,
}) {
  const dedupedFingerprints = new Set()

  // 1. Open issues + open PRs
  for (const item of openItems || []) {
    for (const fp of extractFingerprintsFromText(item?.body || '')) {
      dedupedFingerprints.add(fp)
    }
  }

  // 2. #560 body + paginated comments
  for (const fp of extractFingerprintsFromText(trackerIssueBody || '')) {
    dedupedFingerprints.add(fp)
  }
  for (const comment of trackerComments || []) {
    for (const fp of extractFingerprintsFromText(comment?.body || '')) {
      dedupedFingerprints.add(fp)
    }
  }

  // 3. Closed issues within 72h (scoped to matching eval-sha ONLY when deploySha is exposed)
  const cutoff72h = nowMs - 72 * 3600_000
  for (const item of closedItems || []) {
    if (item?.pull_request) continue
    const closedAt = Date.parse(item?.closed_at || '')
    if (!Number.isFinite(closedAt) || closedAt < cutoff72h) continue
    const body = item?.body || ''
    if (deploySha) {
      const shas = extractShasFromText(body)
      if (!shas.has(deploySha)) continue
    }
    for (const fp of extractFingerprintsFromText(body)) {
      dedupedFingerprints.add(fp)
    }
  }

  // 4. Circuit breaker: >= 3 open non-PR eval-canary issues
  const openEvalIssues = (openItems || []).filter(item => !item?.pull_request && hasLabel(item, 'eval-canary'))
  const circuitBreakerTripped = openEvalIssues.length >= 3

  // 5. Daily cap: >= 2 non-PR eval-canary issues (open or closed) created within 24h
  const cutoff24h = nowMs - 24 * 3600_000
  const seenIssueNumbers = new Set()
  let createdLast24h = 0
  for (const item of [...(openItems || []), ...(closedItems || [])]) {
    if (!item || item.pull_request) continue
    if (!hasLabel(item, 'eval-canary')) continue
    if (item.number !== undefined) {
      if (seenIssueNumbers.has(item.number)) continue
      seenIssueNumbers.add(item.number)
    }
    const createdAt = Date.parse(item.created_at || '')
    if (Number.isFinite(createdAt) && createdAt >= cutoff24h) {
      createdLast24h++
    }
  }
  const dailyCapReached = createdLast24h >= 2

  const toFileChecks = (confirmedChecks || []).filter(c => !dedupedFingerprints.has(c.id))
  const toFileP2 = (confirmedP2Findings || []).filter(f => !dedupedFingerprints.has(f.id))

  let standaloneIssue = null
  if (toFileChecks.length > 0 && !circuitBreakerTripped && !dailyCapReached) {
    const hasP0 = toFileChecks.some(c => c.severity === 'P0')
    const priorityLabel = hasP0 ? 'p0' : 'p1'
    const labels = ['ready-for-red-team', 'eval-canary', priorityLabel]
    const fpMarkers = toFileChecks.map(c => `<!-- eval-fp:${c.id} -->`)
    if (deploySha) fpMarkers.push(`<!-- eval-sha:${deploySha} -->`)

    const summaryLines = toFileChecks.map(
      c => `- **${c.id}** (${c.severity}): ${c.detail}`,
    )
    const titleIds = toFileChecks.map(c => c.id.replace(/^L1:/, '')).slice(0, 3).join(', ')
    const extraSuffix = toFileChecks.length > 3 ? ` (+${toFileChecks.length - 3} more)` : ''
    standaloneIssue = {
      title: `[eval-canary] ${priorityLabel.toUpperCase()} failure: ${titleIds}${extraSuffix}`,
      labels,
      body: [
        '## Deterministic L1 Production Canary Failure',
        '',
        ...summaryLines,
        '',
        ...fpMarkers,
      ].join('\n'),
    }
  }

  let trackerComment = null
  if (toFileP2.length > 0) {
    const fpMarkers = toFileP2.map(f => `<!-- eval-fp:${f.id} -->`)
    if (deploySha) fpMarkers.push(`<!-- eval-sha:${deploySha} -->`)
    const lines = toFileP2.map(f => `- **${f.id}** (P2 ${f.kind}): ${f.detail}`)
    trackerComment = {
      issueNumber: P2_TRACKER_ISSUE_NUMBER,
      body: [
        '### Deterministic L1 Canary P2 Finding(s)',
        '',
        ...lines,
        '',
        ...fpMarkers,
      ].join('\n'),
    }
  }

  return {
    dedupedFingerprints: [...dedupedFingerprints].sort(),
    circuit_breaker_tripped: circuitBreakerTripped,
    daily_cap_reached: dailyCapReached,
    standaloneIssue,
    trackerComment,
  }
}

function parseNextLink(linkHeader) {
  if (typeof linkHeader !== 'string' || !linkHeader) return null
  const parts = linkHeader.split(',')
  for (const part of parts) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="next"/i)
    if (m) return m[1]
  }
  return null
}

async function ghFetchJson(fetchImpl, url, token, init = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': '402index-prod-canary',
    ...(init.headers || {}),
  }
  const res = await fetchWithTimeout(fetchImpl, url, { ...init, headers }, GITHUB_API_TIMEOUT_MS)
  const text = await res.text()
  if (!res.ok) {
    throw new Error(`GitHub API HTTP ${res.status} on ${url}`)
  }
  return {
    data: text ? JSON.parse(text) : null,
    headers: res.headers,
  }
}

async function ghFetchPaginated(fetchImpl, initialUrl, token, maxPages = MAX_GH_PAGES) {
  const all = []
  let url = initialUrl
  for (let page = 0; page < maxPages && url; page++) {
    const { data, headers } = await ghFetchJson(fetchImpl, url, token)
    if (Array.isArray(data)) {
      all.push(...data)
    }
    url = parseNextLink(getHeader(headers, 'link'))
  }
  return all
}

async function executeIssueFiling({
  repo,
  githubToken,
  confirmedChecks,
  confirmedP2Findings,
  deploySha,
  nowMs,
  fetchImpl,
}) {
  if (confirmedChecks.length === 0 && confirmedP2Findings.length === 0) {
    return {
      attempted: false,
      circuit_breaker_tripped: false,
      daily_cap_reached: false,
      createdIssue: null,
      createdComment: null,
      error: null,
    }
  }
  if (!githubToken) {
    return {
      attempted: false,
      circuit_breaker_tripped: false,
      daily_cap_reached: false,
      createdIssue: null,
      createdComment: null,
      error: 'GITHUB_TOKEN not set; skipping issue filing',
    }
  }

  try {
    const apiBase = `https://api.github.com/repos/${repo}`
    const since72h = new Date(nowMs - 72 * 3600_000).toISOString()

    const [openItems, closedItems] = await Promise.all([
      ghFetchPaginated(fetchImpl, `${apiBase}/issues?state=open&per_page=100`, githubToken),
      ghFetchPaginated(
        fetchImpl,
        `${apiBase}/issues?state=closed&since=${encodeURIComponent(since72h)}&per_page=100`,
        githubToken,
      ),
    ])

    let trackerIssueBody = ''
    let trackerComments = []
    try {
      const tracker = await ghFetchJson(fetchImpl, `${apiBase}/issues/${P2_TRACKER_ISSUE_NUMBER}`, githubToken)
      trackerIssueBody = tracker.data?.body || ''
      trackerComments = await ghFetchPaginated(
        fetchImpl,
        `${apiBase}/issues/${P2_TRACKER_ISSUE_NUMBER}/comments?per_page=100`,
        githubToken,
      )
    } catch {
      // Tracker issue #560 unavailable in test/fork; continue cleanly
    }

    const plan = planIssueFiling({
      confirmedChecks,
      confirmedP2Findings,
      openItems,
      closedItems,
      trackerIssueBody,
      trackerComments,
      deploySha,
      nowMs,
    })

    let createdIssue = null
    if (plan.standaloneIssue) {
      const created = await ghFetchJson(fetchImpl, `${apiBase}/issues`, githubToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(plan.standaloneIssue),
      })
      createdIssue = {
        number: created.data?.number ?? null,
        html_url: created.data?.html_url ?? null,
        labels: plan.standaloneIssue.labels,
      }
    }

    let createdComment = null
    if (plan.trackerComment) {
      const created = await ghFetchJson(
        fetchImpl,
        `${apiBase}/issues/${plan.trackerComment.issueNumber}/comments`,
        githubToken,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: plan.trackerComment.body }),
        },
      )
      createdComment = {
        issueNumber: plan.trackerComment.issueNumber,
        id: created.data?.id ?? null,
      }
    }

    return {
      attempted: true,
      circuit_breaker_tripped: plan.circuit_breaker_tripped,
      daily_cap_reached: plan.daily_cap_reached,
      createdIssue,
      createdComment,
      error: null,
    }
  } catch (err) {
    return {
      attempted: true,
      circuit_breaker_tripped: false,
      daily_cap_reached: false,
      createdIssue: null,
      createdComment: null,
      error: sanitizeErrorMessage(err),
    }
  }
}

export function formatMarkdownSummary(report) {
  const statusLabel = report.exitCode === 0 ? 'PASS' : report.exitCode === 1 ? 'P1 FAIL' : 'P0 FAIL'
  const lines = [
    `## 402index L1 Prod Canary — ${statusLabel}`,
    '',
    `- **Timestamp:** ${report.timestamp}`,
    `- **Base URL:** ${report.baseUrl}`,
    `- **Router URL:** ${report.routerUrl}`,
    `- **Exit Code:** \`${report.exitCode}\``,
    '',
    '| Check | Severity | Status | Detail |',
    '| --- | --- | --- | --- |',
  ]

  for (const c of report.checks || []) {
    const safeDetail = String(c.detail || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
    lines.push(`| \`${c.id}\` | ${c.severity} | ${c.status.toUpperCase()} | ${safeDetail} |`)
  }

  if (Array.isArray(report.p2Findings) && report.p2Findings.length > 0) {
    lines.push('', '### P2 Findings', '')
    for (const f of report.p2Findings) {
      lines.push(`- \`${f.id}\` (${f.kind}): ${f.detail}`)
    }
  }

  if (report.filing?.attempted) {
    lines.push('', '### Issue Filing', '')
    if (report.filing.error) {
      lines.push(`- **Error:** ${report.filing.error}`)
    } else {
      lines.push(`- **Circuit breaker tripped:** ${report.filing.circuit_breaker_tripped}`)
      lines.push(`- **Daily cap reached:** ${report.filing.daily_cap_reached}`)
      if (report.filing.createdIssue) {
        lines.push(`- **Standalone issue:** #${report.filing.createdIssue.number}`)
      }
      if (report.filing.createdComment) {
        lines.push(`- **P2 tracker comment:** #${report.filing.createdComment.issueNumber}`)
      }
    }
  }

  lines.push('')
  return lines.join('\n')
}

function readJsonFileIfExists(fsImpl, filePath) {
  if (!filePath) return null
  try {
    if (!fsImpl.existsSync(filePath)) return null
    const raw = fsImpl.readFileSync(filePath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function writeFileEnsuringDir(fsImpl, filePath, content) {
  const dir = path.dirname(filePath)
  if (dir && dir !== '.') {
    fsImpl.mkdirSync(dir, { recursive: true })
  }
  fsImpl.writeFileSync(filePath, content, 'utf8')
}

export async function runCanary(options = {}) {
  const baseUrl = stripTrailingSlash(options.baseUrl || DEFAULT_BASE_URL)
  const routerUrl = stripTrailingSlash(options.routerUrl || DEFAULT_ROUTER_URL)
  const repo = options.repo || DEFAULT_REPO
  const confirmRetries = options.confirmRetries ?? DEFAULT_CONFIRM_RETRIES
  const confirmDelayMs = options.confirmDelayMs ?? DEFAULT_CONFIRM_DELAY_MS
  const p95BudgetMs = options.p95BudgetMs ?? DEFAULT_P95_BUDGET_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const stateFile = options.stateFile || null
  const summaryFile = options.summaryFile || null
  const fileIssues = Boolean(options.fileIssues)
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const nowFn = options.nowFn || (() => Date.now())
  const sleepFn = options.sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const fsImpl = options.fsImpl || fs
  const githubToken = options.githubToken !== undefined ? options.githubToken : process.env.GITHUB_TOKEN

  const startNowMs = nowFn()
  const nowIso = new Date(startNowMs).toISOString()
  const todayUtcDate = nowIso.slice(0, 10)

  // Load allowlist
  let allowlistEntries
  if (Array.isArray(options.allowlist)) {
    allowlistEntries = options.allowlist
  } else {
    const allowlistPath = options.allowlistPath || DEFAULT_ALLOWLIST_PATH
    const raw = fsImpl.readFileSync(allowlistPath, 'utf8')
    allowlistEntries = JSON.parse(raw)
  }
  const { activeMap, expiredEntries } = evaluateAllowlist(allowlistEntries, todayUtcDate)

  const probeHost = await deriveProbeHost({
    baseUrl,
    probeHostOverride: options.probeHost || null,
    fetchImpl,
    timeoutMs,
  })

  const resultsById = new Map()
  let deploySha = null

  const runCheckIds = async (targetIds) => {
    const idSet = new Set(targetIds)

    // 1. Run L1:latency-slo-6-shapes sequentially in isolation
    if (idSet.has('L1:latency-slo-6-shapes')) {
      const outcome = await runLatencySloCheck({
        baseUrl,
        probeHost,
        p95BudgetMs,
        fetchImpl,
        nowFn,
        timeoutMs,
      })
      resultsById.set('L1:latency-slo-6-shapes', outcome)
    }

    // 2. Run remaining checks with bounded concurrency (4), sharing ONE /api/v1/health fetch per round
    const tasks = []

    const healthIds = [...HEALTH_GROUP_IDS].filter(id => idSet.has(id))
    if (healthIds.length > 0) {
      tasks.push(async () => {
        const healthResp = await fetchJsonSafe(fetchImpl, `${baseUrl}/api/v1/health`, {}, timeoutMs)
        const sha = extractDeploySha(healthResp)
        if (sha) deploySha = sha
        if (idSet.has('L1:health-ok')) resultsById.set('L1:health-ok', evaluateHealthOk(healthResp))
        if (idSet.has('L1:health-backup-fresh')) resultsById.set('L1:health-backup-fresh', evaluateHealthBackupFresh(healthResp))
        if (idSet.has('L1:vec-worker-ready')) resultsById.set('L1:vec-worker-ready', evaluateVecWorkerReady(healthResp))
        if (idSet.has('L1:graph-ready')) resultsById.set('L1:graph-ready', evaluateGraphReady(healthResp))
      })
    }

    const individualRunners = [
      ['L1:router-health-ok', () => runRouterHealthCheck({ routerUrl, fetchImpl, timeoutMs })],
      ['L1:hostname-fast-path', () => runHostnameFastPathCheck({ baseUrl, probeHost, fetchImpl, timeoutMs })],
      ['L1:services-id-pii-denylist', () => runPiiDenylistCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:openapi-admin-and-cache', () => runOpenapiCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:sort-reliability-order', () => runSortReliabilityCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:sort-price-order', () => runSortPriceCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:stablecoin-micro-usdc-sanity', () => runStablecoinSanityCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:mcp-cors-preflight', () => runMcpCorsPreflightCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:mcp-post-auth-or-handshake', () => runMcpPostCheck({ baseUrl, fetchImpl, timeoutMs })],
      ['L1:root-and-skill-available', () => runRootAndSkillCheck({ baseUrl, fetchImpl, timeoutMs })],
    ]

    for (const [id, fn] of individualRunners) {
      if (idSet.has(id)) {
        tasks.push(async () => {
          resultsById.set(id, await fn())
        })
      }
    }

    await runWithConcurrency(tasks, MAX_CONCURRENCY)
  }

  // Round 0: run all 15 checks
  await runCheckIds(CHECK_DEFS.map(c => c.id))

  // Confirmation retry rounds: sleep ONCE per retry round across all non-allowlisted failed checks
  const failedRetryIds = new Set()
  for (let round = 1; round <= confirmRetries; round++) {
    const failedIds = CHECK_DEFS
      .map(c => c.id)
      .filter(id => !resultsById.get(id)?.passed && !activeMap.has(id))

    if (failedIds.length === 0) break

    await sleepFn(confirmDelayMs)
    await runCheckIds(failedIds)

    if (round === confirmRetries) {
      for (const id of failedIds) {
        if (!resultsById.get(id)?.passed) {
          failedRetryIds.add(id)
        }
      }
    }
  }

  // Build final check array applying active allowlist entries
  const checks = CHECK_DEFS.map(({ id, severity }) => {
    const raw = resultsById.get(id) || { passed: false, detail: 'check did not execute' }
    if (raw.passed) {
      return { id, severity, status: 'pass', detail: raw.detail, failedRetry: false }
    }
    if (activeMap.has(id)) {
      const entry = activeMap.get(id)
      return {
        id,
        severity,
        status: 'allowlisted',
        detail: `allowlisted until ${entry.review_by} (${entry.reason}); underlying: ${raw.detail}`,
        failedRetry: false,
      }
    }
    return {
      id,
      severity,
      status: 'fail',
      detail: raw.detail,
      failedRetry: failedRetryIds.has(id),
    }
  })

  // Expired allowlist entries ALWAYS emit a P2 review_expired finding
  const p2Findings = expiredEntries.map(entry => ({
    id: `L1:allowlist-expired:${entry.fingerprint}`,
    severity: 'P2',
    kind: 'review_expired',
    fingerprint: entry.fingerprint,
    review_by: entry.review_by,
    detail: `Allowlist waiver for ${entry.fingerprint} expired on ${entry.review_by} (reason: ${entry.reason})`,
  }))

  // Load previous state and compute updated hysteresis state
  const prevState = stateFile ? readJsonFileIfExists(fsImpl, stateFile) : null
  const { nextState, confirmedChecks, confirmedP2Findings } = applyHysteresis(
    checks,
    p2Findings,
    prevState,
    { hasStateFile: Boolean(stateFile), confirmRetries, nowIso },
  )

  // ALWAYS persist updated hysteresis state BEFORE attempting --file-issues
  if (stateFile) {
    writeFileEnsuringDir(fsImpl, stateFile, JSON.stringify(nextState, null, 2) + '\n')
  }

  // Anti-spam GitHub issue filing (optional, gated by --file-issues)
  let filing = {
    attempted: false,
    circuit_breaker_tripped: false,
    daily_cap_reached: false,
    createdIssue: null,
    createdComment: null,
    error: null,
  }
  if (fileIssues) {
    filing = await executeIssueFiling({
      repo,
      githubToken,
      confirmedChecks,
      confirmedP2Findings,
      deploySha,
      nowMs: startNowMs,
      fetchImpl,
    })
  }

  const hasP0Fail = checks.some(c => c.status === 'fail' && c.severity === 'P0')
  const hasP1Fail = checks.some(c => c.status === 'fail' && c.severity === 'P1')
  const exitCode = hasP0Fail ? 2 : hasP1Fail ? 1 : 0

  const report = {
    timestamp: nowIso,
    baseUrl,
    routerUrl,
    probeHost,
    deploySha,
    exitCode,
    checks: checks.map(({ failedRetry, ...rest }) => rest),
    p2Findings,
    filing,
  }

  if (summaryFile) {
    writeFileEnsuringDir(fsImpl, summaryFile, formatMarkdownSummary(report))
  }

  return report
}

export async function main(argv = process.argv.slice(2)) {
  let opts
  try {
    opts = parseArgs(argv, process.env)
  } catch (err) {
    console.error(`Error: ${sanitizeErrorMessage(err)}`)
    console.error('Run with --help for usage.')
    process.exit(2)
  }

  if (opts.help) {
    process.stdout.write(usageText())
    process.exit(0)
  }

  const report = await runCanary({
    baseUrl: opts.baseUrl,
    routerUrl: opts.routerUrl,
    allowlistPath: opts.allowlistPath,
    stateFile: opts.stateFile,
    summaryFile: opts.summaryFile,
    repo: opts.repo,
    confirmRetries: opts.confirmRetries,
    confirmDelayMs: opts.confirmDelayMs,
    p95BudgetMs: opts.p95BudgetMs,
    timeoutMs: opts.timeoutMs,
    probeHost: opts.probeHost,
    fileIssues: opts.fileIssues,
  })

  if (opts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
  } else {
    process.stdout.write(formatMarkdownSummary(report))
  }

  process.exit(report.exitCode)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`Fatal canary error: ${sanitizeErrorMessage(err)}`)
    process.exit(2)
  })
}
