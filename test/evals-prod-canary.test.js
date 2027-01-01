import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import {
  runCanary,
  parseArgs,
  evaluateAllowlist,
  applyHysteresis,
  formatMarkdownSummary,
} from '../scripts/evals/prod-canary.mjs'

const BASE_URL = 'https://402index.io'
const ROUTER_URL = 'https://router-production-efda.up.railway.app'
const PROBE_HOST = 'api.example-probe.test'

function makeResponse(body, { status = 200, headers = {} } = {}) {
  const hdrs = new Headers(headers)
  const textBody = typeof body === 'string' ? body : JSON.stringify(body)
  if (typeof body !== 'string' && !hdrs.has('content-type')) {
    hdrs.set('content-type', 'application/json')
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: hdrs,
    async text() {
      return textBody
    },
    async json() {
      return JSON.parse(textBody)
    },
  }
}

function healthyBackup() {
  return {
    enabled: true,
    stale: false,
    age_hours: 4.5,
    last_success_at: '2026-12-31T18:00:00.000Z',
    consecutive_failures: 0,
    last_verify_ok: true,
  }
}

function makeHealthyFixtures(overrides = {}) {
  const healthBody = overrides.healthBody ?? {
    status: 'ok',
    total_endpoints: 1234,
    vec_available: true,
    vec_worker: { enabled: true, ready: true, count: 1200 },
    vec_circuit: { state: 'closed' },
    graph: { enabled: true, ready: true },
    backup: healthyBackup(),
  }

  const routerHealthBody = overrides.routerHealthBody ?? {
    status: 'ok',
    backup: healthyBackup(),
  }

  const servicesLimit1 = overrides.servicesLimit1 ?? {
    services: [
      {
        id: 'svc-001',
        name: 'Probe Service',
        url: `https://${PROBE_HOST}/v1/data`,
        protocol: 'x402',
      },
    ],
    total: 1234,
  }

  const serviceDetail = overrides.serviceDetail ?? {
    id: 'svc-001',
    name: 'Probe Service',
    url: `https://${PROBE_HOST}/v1/data`,
    protocol: 'x402',
    health_status: 'healthy',
    nested: { tags: ['ai'] },
  }

  const openapiBody = overrides.openapiBody ?? {
    openapi: '3.1.0',
    paths: {
      '/api/v1/services': { get: {} },
      '/api/v1/health': { get: {} },
    },
  }

  const reliabilityServices = overrides.reliabilityServices ?? {
    services: [
      { id: 'r1', reliability_score: 99 },
      { id: 'r2', reliability_score: 95 },
      { id: 'r3', reliability_score: 95 },
      { id: 'r4', reliability_score: null },
      { id: 'r5', reliability_score: null },
    ],
    total: 5,
  }

  const priceServices = overrides.priceServices ?? {
    services: [
      { id: 'p1', price_usd: 0.001 },
      { id: 'p2', price_usd: 0.01 },
      { id: 'p3', price_usd: 0.01 },
      { id: 'p4', price_usd: null },
    ],
    total: 4,
  }

  const mppServices = overrides.mppServices ?? {
    services: [
      { id: 'm1', protocol: 'MPP', payment_asset: 'USDC', payment_network: 'Tempo', price_usd: 0.05 },
      { id: 'm2', protocol: 'MPP', payment_asset: null, payment_network: 'tempo', price_usd: 0.02 },
    ],
    total: 2,
  }

  const x402HealthyServices = overrides.x402HealthyServices ?? {
    services: [
      { id: 'x1', protocol: 'x402', payment_asset: 'USDC', payment_network: 'Base', price_usd: 0.01 },
      { id: 'x2', protocol: 'x402', payment_asset: 'BTC', payment_network: 'Lightning', price_usd: 150 },
    ],
    total: 2,
  }

  const calls = []

  const fetchImpl = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const urlStr = String(url)
    const hdrs = new Headers(init.headers || {})
    calls.push({ url: urlStr, method, headers: hdrs, body: init.body, signal: init.signal })

    if (overrides.onFetch) {
      const custom = await overrides.onFetch(urlStr, init, calls)
      if (custom !== undefined) return custom
    }

    if (urlStr === `${BASE_URL}/api/v1/health`) {
      if (overrides.healthResponse) return overrides.healthResponse()
      return makeResponse(healthBody, { headers: overrides.healthHeaders || {} })
    }
    if (urlStr === `${ROUTER_URL}/health`) {
      if (overrides.routerResponse) return overrides.routerResponse()
      return makeResponse(routerHealthBody)
    }
    if (urlStr === `${BASE_URL}/api/v1/services?limit=1`) {
      if (overrides.servicesLimit1Response) return overrides.servicesLimit1Response()
      return makeResponse(servicesLimit1)
    }
    if (urlStr === `${BASE_URL}/api/v1/services/svc-001`) {
      if (overrides.serviceDetailResponse) return overrides.serviceDetailResponse()
      return makeResponse(serviceDetail)
    }
    if (urlStr === `${BASE_URL}/api/v1/services?limit=20`) {
      return makeResponse({ services: [], total: 100 })
    }
    if (urlStr === `${BASE_URL}/api/v1/services?category=ai&protocol=x402&limit=20`) {
      return makeResponse({ services: [], total: 10 })
    }
    if (urlStr.startsWith(`${BASE_URL}/api/v1/services?q=`) && urlStr.includes('weather+forecast+api')) {
      if (overrides.semanticResponse) return overrides.semanticResponse()
      return makeResponse({ services: [], total: 5 })
    }
    if (urlStr.startsWith(`${BASE_URL}/api/v1/services?q=`)) {
      if (overrides.hostnameSearchResponse) return overrides.hostnameSearchResponse(urlStr)
      return makeResponse({ services: [{ id: 'svc-001' }], total: 2 })
    }
    if (urlStr === `${BASE_URL}/api/v1/opportunities`) {
      return makeResponse({ opportunities: [] })
    }
    if (urlStr === `${BASE_URL}/api/v1/openapi.json`) {
      if (overrides.openapiResponse) return overrides.openapiResponse()
      return makeResponse(openapiBody, {
        headers: { 'cache-control': 'public, max-age=300, stale-while-revalidate=3600' },
      })
    }
    if (urlStr === `${BASE_URL}/api/v1/services?protocol=x402&health=healthy&sort=reliability&limit=10`) {
      return makeResponse(reliabilityServices)
    }
    if (urlStr === `${BASE_URL}/api/v1/services?protocol=x402&health=healthy&sort=price&limit=10`) {
      return makeResponse(priceServices)
    }
    if (urlStr === `${BASE_URL}/api/v1/services?protocol=mpp&health=healthy&limit=20`) {
      return makeResponse(mppServices)
    }
    if (urlStr === `${BASE_URL}/api/v1/services?protocol=x402&health=healthy&limit=20`) {
      return makeResponse(x402HealthyServices)
    }
    if (urlStr === `${BASE_URL}/mcp` && method === 'OPTIONS') {
      if (overrides.mcpOptionsResponse) return overrides.mcpOptionsResponse(hdrs)
      return makeResponse('', {
        status: 204,
        headers: {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
        },
      })
    }
    if (urlStr === `${BASE_URL}/mcp` && method === 'POST') {
      if (overrides.mcpPostResponse) return overrides.mcpPostResponse(hdrs, init.body)
      return makeResponse({ jsonrpc: '2.0', id: 1, result: { tools: [] } }, { status: 200 })
    }
    if (urlStr === `${BASE_URL}/`) {
      if (overrides.rootResponse) return overrides.rootResponse()
      return makeResponse('<!doctype html><html><body>402 Index</body></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    }
    if (urlStr === `${BASE_URL}/SKILL.md`) {
      if (overrides.skillResponse) return overrides.skillResponse()
      return makeResponse('# 402 Index Skill\n', {
        status: 200,
        headers: { 'content-type': 'text/markdown' },
      })
    }

    throw new Error(`Unexpected fetch in test: ${method} ${urlStr}`)
  }

  return { fetchImpl, calls }
}

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'eval-canary-test-'))
}

describe('scripts/evals/prod-canary.mjs', () => {
  it('CLI --help prints usage and exits 0', () => {
    const out = execFileSync(process.execPath, ['scripts/evals/prod-canary.mjs', '--help'], {
      encoding: 'utf8',
    })
    assert.match(out, /--base-url/)
    assert.match(out, /--file-issues/)
    assert.match(out, /--summary-file/)
  })

  it('parseArgs parses defaults and overrides', () => {
    const defaults = parseArgs([], {})
    assert.equal(defaults.baseUrl, 'https://402index.io')
    assert.equal(defaults.routerUrl, 'https://router-production-efda.up.railway.app')
    assert.equal(defaults.allowlistPath, 'scripts/evals/allowlist.json')
    assert.equal(defaults.repo, 'ryanthegentry/402index')
    assert.equal(defaults.confirmRetries, 1)
    assert.equal(defaults.confirmDelayMs, 45000)
    assert.equal(defaults.p95BudgetMs, 800)
    assert.equal(defaults.timeoutMs, 8000)
    assert.equal(defaults.fileIssues, false)
    assert.equal(defaults.json, false)

    const custom = parseArgs([
      '--base-url', 'https://staging.example.test/',
      '--router-url', 'https://router.example.test/',
      '--state-file', '/tmp/s.json',
      '--summary-file', '/tmp/sum.md',
      '--repo', 'org/repo',
      '--confirm-retries', '2',
      '--confirm-delay-ms', '100',
      '--p95-budget-ms', '500',
      '--timeout-ms', '2000',
      '--probe-host', 'custom.example.test',
      '--json',
      '--file-issues',
    ], {})
    assert.equal(custom.baseUrl, 'https://staging.example.test')
    assert.equal(custom.routerUrl, 'https://router.example.test')
    assert.equal(custom.stateFile, '/tmp/s.json')
    assert.equal(custom.summaryFile, '/tmp/sum.md')
    assert.equal(custom.repo, 'org/repo')
    assert.equal(custom.confirmRetries, 2)
    assert.equal(custom.confirmDelayMs, 100)
    assert.equal(custom.p95BudgetMs, 500)
    assert.equal(custom.timeoutMs, 2000)
    assert.equal(custom.probeHost, 'custom.example.test')
    assert.equal(custom.json, true)
    assert.equal(custom.fileIssues, true)
  })

  it('all 15 checks pass on healthy fixtures, share /api/v1/health fetch, and derive dynamic probeHost', async () => {
    const { fetchImpl, calls } = makeHealthyFixtures()
    let now = Date.parse('2026-12-31T20:00:00.000Z')
    const sleeps = []
    const result = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 1,
      confirmDelayMs: 45000,
      fetchImpl,
      nowFn: () => {
        now += 10
        return now
      },
      sleepFn: async (ms) => { sleeps.push(ms) },
    })

    assert.equal(result.exitCode, 0)
    assert.equal(result.checks.length, 15)
    for (const c of result.checks) {
      assert.equal(c.status, 'pass', `Expected ${c.id} to pass, got ${c.status}: ${c.detail}`)
    }
    assert.equal(sleeps.length, 0, 'no retry sleep when all checks pass')

    // Health fetch count: 1 shared for checks #1/#2/#4/#5 + 1 warmup + 1 timed in check #6 = 3 total
    const healthCalls = calls.filter(c => c.url === `${BASE_URL}/api/v1/health`)
    assert.equal(healthCalls.length, 3)

    // Probe host derived dynamically from services?limit=1
    const hostCalls = calls.filter(c => c.url === `${BASE_URL}/api/v1/services?q=${encodeURIComponent(PROBE_HOST)}&limit=5`)
    assert.ok(hostCalls.length >= 2, 'dynamic probe host must be used by checks #6 and #7')

    // Verify required MCP headers
    const optCall = calls.find(c => c.url === `${BASE_URL}/mcp` && c.method === 'OPTIONS')
    assert.equal(optCall.headers.get('origin'), 'https://402index.io')
    assert.equal(optCall.headers.get('access-control-request-method'), 'POST')

    const postCall = calls.find(c => c.url === `${BASE_URL}/mcp` && c.method === 'POST')
    assert.equal(postCall.headers.get('content-type'), 'application/json')
    assert.equal(postCall.headers.get('accept'), 'application/json, text/event-stream')
  })

  it('health outage fails Checks #1, #2, #4, #5 and exits 2 with single batched retry sleep', async () => {
    const { fetchImpl } = makeHealthyFixtures({
      healthResponse: () => makeResponse('Service Unavailable', { status: 503, headers: { 'content-type': 'text/plain' } }),
    })
    const sleeps = []
    const result = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 1,
      confirmDelayMs: 45000,
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async (ms) => { sleeps.push(ms) },
    })

    assert.equal(result.exitCode, 2)
    assert.deepEqual(sleeps, [45000], 'must sleep once per retry round across all failed checks')
    const byId = Object.fromEntries(result.checks.map(c => [c.id, c]))
    assert.equal(byId['L1:health-ok'].status, 'fail')
    assert.equal(byId['L1:health-backup-fresh'].status, 'fail')
    assert.equal(byId['L1:vec-worker-ready'].status, 'fail')
    assert.equal(byId['L1:graph-ready'].status, 'fail')
    assert.equal(byId['L1:latency-slo-6-shapes'].status, 'fail')
  })

  it('Checks #2 and #3 validate PublicBackupStatus predicates (including null last_verify_ok pass and stale/age/failures fail)', async () => {
    // last_verify_ok: null is allowed
    const passFixtures = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 10,
        vec_available: true,
        backup: { ...healthyBackup(), last_verify_ok: null },
      },
      routerHealthBody: {
        status: 'ok',
        backup: { ...healthyBackup(), last_verify_ok: null },
      },
    })
    const passRes = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      fetchImpl: passFixtures.fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(passRes.exitCode, 0)

    // stale backup on main & age_hours > 36 on router both fail (P0 -> exit 2)
    const failFixtures = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 10,
        vec_available: true,
        backup: { ...healthyBackup(), stale: true },
      },
      routerHealthBody: {
        status: 'ok',
        backup: { ...healthyBackup(), age_hours: 37, last_verify_ok: false },
      },
    })
    const failRes = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      fetchImpl: failFixtures.fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(failRes.exitCode, 2)
    const byId = Object.fromEntries(failRes.checks.map(c => [c.id, c]))
    assert.equal(byId['L1:health-backup-fresh'].status, 'fail')
    assert.equal(byId['L1:router-health-ok'].status, 'fail')
  })

  it('Checks #4, #5, #6, #7 fail on vec/graph degradation, latency p95 breach, and X-402index-Search-Degraded', async () => {
    let clock = Date.parse('2026-12-31T20:00:00.000Z')
    const { fetchImpl } = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 100,
        vec_available: true,
        vec_worker: { enabled: true, ready: true, count: 100 },
        vec_circuit: { state: 'open' },
        graph: { enabled: true, ready: false },
        backup: healthyBackup(),
      },
      semanticResponse: () => makeResponse({ services: [], total: 0 }, {
        headers: { 'x-402index-search-degraded': 'vec-circuit-open' },
      }),
      hostnameSearchResponse: () => makeResponse({ services: [], total: 0 }),
    })

    const res = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      p95BudgetMs: 100,
      fetchImpl,
      nowFn: () => {
        clock += 250
        return clock
      },
      sleepFn: async () => {},
    })

    assert.equal(res.exitCode, 1, 'P1-only failures must exit 1')
    const byId = Object.fromEntries(res.checks.map(c => [c.id, c]))
    assert.equal(byId['L1:vec-worker-ready'].status, 'fail')
    assert.equal(byId['L1:graph-ready'].status, 'fail')
    assert.equal(byId['L1:latency-slo-6-shapes'].status, 'fail')
    assert.equal(byId['L1:hostname-fast-path'].status, 'fail')
  })

  it('Check #8 recursively detects PII denylist keys and NEVER emits leaked values in JSON, state, summary, or GitHub issue payloads', async () => {
    const tmpDir = createTempDir()
    const stateFile = path.join(tmpDir, 'eval-state.json')
    const summaryFile = path.join(tmpDir, 'summary.md')
    const secretEmail = 'synthetic-leaked-owner@example.invalid'
    const secretJanitor = 'synthetic-janitor-secret-payload'

    // Seed streak = 1 so this run triggers issue filing
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      updated_at: '2026-12-31T19:00:00.000Z',
      streaks: {
        'L1:services-id-pii-denylist': { consecutive_failures: 1, last_status: 'fail', last_seen_at: '2026-12-31T19:00:00.000Z' },
      },
    }))

    const postedBodies = []
    const { fetchImpl: baseFetch } = makeHealthyFixtures({
      serviceDetail: {
        id: 'svc-001',
        name: 'Leaking Service',
        meta: {
          deep: [{ contact_email: secretEmail, janitor_notes: secretJanitor }],
        },
        retired_batch: 'batch-99',
      },
    })

    const fetchImpl = async (url, init = {}) => {
      const urlStr = String(url)
      if (urlStr.startsWith('https://api.github.com/')) {
        if ((init.method || 'GET').toUpperCase() === 'POST') {
          postedBodies.push(String(init.body))
          return makeResponse({ number: 777, html_url: 'https://github.com/ryanthegentry/402index/issues/777' }, { status: 201 })
        }
        if (urlStr.includes('/issues/560/comments')) return makeResponse([])
        if (urlStr.includes('/issues/560')) return makeResponse({ number: 560, body: '' })
        return makeResponse([])
      }
      return baseFetch(url, init)
    }

    const res = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      stateFile,
      summaryFile,
      confirmRetries: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-gh-token-value',
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })

    assert.equal(res.exitCode, 2)
    const piiCheck = res.checks.find(c => c.id === 'L1:services-id-pii-denylist')
    assert.equal(piiCheck.status, 'fail')
    assert.match(piiCheck.detail, /contact_email/)
    assert.match(piiCheck.detail, /janitor_notes/)
    assert.match(piiCheck.detail, /retired_batch/)

    const allOutputs = [
      JSON.stringify(res),
      fs.readFileSync(stateFile, 'utf8'),
      fs.readFileSync(summaryFile, 'utf8'),
      ...postedBodies,
    ].join('\n')

    assert.ok(!allOutputs.includes(secretEmail), 'leaked email value MUST NOT appear anywhere')
    assert.ok(!allOutputs.includes(secretJanitor), 'leaked janitor value MUST NOT appear anywhere')
    assert.ok(!allOutputs.includes('test-synthetic-gh-token-value'), 'GITHUB_TOKEN MUST NOT appear anywhere')
    assert.equal(postedBodies.length, 1, 'should file one issue for confirmed P0')
  })

  it('Checks #9, #10, #11, #12, #13, #14, #15 detect contract violations accurately', async () => {
    const { fetchImpl } = makeHealthyFixtures({
      openapiResponse: () => makeResponse({
        openapi: '3.1.0',
        paths: { '/api/v1/admin/users': { get: {} } },
      }, { headers: { 'cache-control': 'public, max-age=86400' } }),
      reliabilityServices: {
        services: [
          { id: 'r1', reliability_score: 90 },
          { id: 'r2', reliability_score: null },
          { id: 'r3', reliability_score: 80 },
        ],
      },
      priceServices: {
        services: [
          { id: 'p1', price_usd: 0.05 },
          { id: 'p2', price_usd: 0.01 },
        ],
      },
      mppServices: {
        services: [
          { id: 'm-bad', protocol: 'MPP', payment_asset: null, payment_network: 'Tempo', price_usd: 1000 },
        ],
      },
      mcpOptionsResponse: () => makeResponse('', { status: 403 }),
      mcpPostResponse: () => makeResponse('<html><body>502 Bad Gateway</body></html>', {
        status: 401,
        headers: { 'content-type': 'text/html' },
      }),
      skillResponse: () => makeResponse('   ', { status: 200 }),
    })

    const res = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })

    assert.equal(res.exitCode, 2)
    const byId = Object.fromEntries(res.checks.map(c => [c.id, c]))
    assert.equal(byId['L1:openapi-admin-and-cache'].status, 'fail')
    assert.equal(byId['L1:sort-reliability-order'].status, 'fail')
    assert.equal(byId['L1:sort-price-order'].status, 'fail')
    assert.equal(byId['L1:stablecoin-micro-usdc-sanity'].status, 'fail')
    assert.equal(byId['L1:mcp-cors-preflight'].status, 'fail')
    assert.equal(byId['L1:mcp-post-auth-or-handshake'].status, 'fail')
    assert.equal(byId['L1:root-and-skill-available'].status, 'fail')
  })

  it('Check #14 accepts SSE JSON-RPC 200 and RFC 9728 401 with Bearer + resource_metadata', async () => {
    const sseFixtures = makeHealthyFixtures({
      mcpPostResponse: () => makeResponse(
        'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"tools":[]}}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    })
    const sseRes = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      fetchImpl: sseFixtures.fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(sseRes.checks.find(c => c.id === 'L1:mcp-post-auth-or-handshake').status, 'pass')

    const auth401Fixtures = makeHealthyFixtures({
      mcpPostResponse: () => makeResponse(
        { error: 'unauthorized' },
        {
          status: 401,
          headers: {
            'content-type': 'application/json',
            'www-authenticate': 'Bearer realm="mcp", resource_metadata="https://402index.io/.well-known/oauth-protected-resource/mcp"',
          },
        },
      ),
    })
    const authRes = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      fetchImpl: auth401Fixtures.fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(authRes.checks.find(c => c.id === 'L1:mcp-post-auth-or-handshake').status, 'pass')
  })

  it('allowlist suppresses active entries (resetting streak) and emits P2 review_expired without suppressing expired entries', async () => {
    const tmpDir = createTempDir()
    const stateFile = path.join(tmpDir, 'eval-state.json')
    fs.writeFileSync(stateFile, JSON.stringify({
      version: 1,
      updated_at: '2026-12-31T19:00:00.000Z',
      streaks: {
        'L1:graph-ready': { consecutive_failures: 3, last_status: 'fail', last_seen_at: '2026-12-31T19:00:00.000Z' },
      },
    }))

    const { fetchImpl } = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 100,
        vec_available: true,
        graph: { enabled: true, ready: false },
        vec_worker: { enabled: true, ready: false, count: 0 },
        backup: healthyBackup(),
      },
    })

    const allowlist = [
      { fingerprint: 'L1:graph-ready', reason: 'Planned rebuild', review_by: '2027-01-05' },
      { fingerprint: 'L1:vec-worker-ready', reason: 'Old waiver', review_by: '2026-12-30' },
    ]

    const res = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist,
      stateFile,
      confirmRetries: 0,
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })

    const byId = Object.fromEntries(res.checks.map(c => [c.id, c]))
    assert.equal(byId['L1:graph-ready'].status, 'allowlisted')
    assert.equal(byId['L1:vec-worker-ready'].status, 'fail', 'expired allowlist entry MUST NOT suppress failure')
    assert.equal(res.exitCode, 1)

    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(saved.streaks['L1:graph-ready'].consecutive_failures, 0, 'allowlisted check must reset hysteresis streak')

    assert.equal(res.p2Findings.length, 1)
    assert.equal(res.p2Findings[0].id, 'L1:allowlist-expired:L1:vec-worker-ready')
    assert.equal(res.p2Findings[0].kind, 'review_expired')
  })

  it('persists hysteresis state BEFORE filing so GitHub API errors never lose consecutive_failures', async () => {
    const tmpDir = createTempDir()
    const stateFile = path.join(tmpDir, 'nested', 'eval-state.json')
    const { fetchImpl: baseFetch } = makeHealthyFixtures({
      routerResponse: () => makeResponse({ status: 'degraded' }, { status: 500 }),
    })

    const fetchImpl = async (url, init = {}) => {
      if (String(url).startsWith('https://api.github.com/')) {
        return makeResponse({ message: 'Internal Server Error' }, { status: 500 })
      }
      return baseFetch(url, init)
    }

    // Run 1: streak becomes 1 -> no filing yet, state saved
    const run1 = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      stateFile,
      confirmRetries: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(run1.exitCode, 2)
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).streaks['L1:router-health-ok'].consecutive_failures, 1)

    // Run 2: streak becomes 2 -> GitHub API fails, yet stateFile is ALREADY persisted with streak 2
    const run2 = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      stateFile,
      confirmRetries: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:30:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(run2.exitCode, 2)
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).streaks['L1:router-health-ok'].consecutive_failures, 2)
    assert.ok(run2.filing.error, 'GitHub API error should be surfaced in filing report')
  })

  it('refuses to file without --state-file when --confirm-retries 0, and aborts hanging probes via AbortController', async () => {
    const { fetchImpl: baseFetch } = makeHealthyFixtures({
      routerResponse: () => new Promise((_, reject) => {
        // Never resolves unless aborted
      }),
    })

    let sawAbortedSignal = false
    const fetchImpl = async (url, init = {}) => {
      if (String(url) === `${ROUTER_URL}/health`) {
        return new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            sawAbortedSignal = true
            reject(new DOMException('Aborted', 'AbortError'))
          })
        })
      }
      if (String(url).startsWith('https://api.github.com/')) {
        throw new Error('Must NOT call GitHub API when unconfirmed')
      }
      return baseFetch(url, init)
    }

    const res = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      timeoutMs: 30,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })

    assert.equal(sawAbortedSignal, true, 'hanging probe must be aborted via AbortController timeout')
    assert.equal(res.exitCode, 2)
    assert.equal(res.checks.find(c => c.id === 'L1:router-health-ok').status, 'fail')
    assert.equal(res.filing.createdIssue, null)
  })

  it('dedups across open issues, open PRs, #560 body & paginated comments, and 72h closed issues (with/without deploy SHA)', async () => {
    const nowMs = Date.parse('2026-12-31T20:00:00.000Z')
    const closedRecent = new Date(nowMs - 2 * 3600_000).toISOString()

    const { fetchImpl: baseFetch } = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 100,
        vec_available: true,
        build_sha: 'abc1234',
        vec_worker: { enabled: true, ready: false, count: 0 },
        graph: { enabled: true, ready: false },
        backup: { ...healthyBackup(), stale: true },
      },
      routerHealthBody: { status: 'down' },
      skillResponse: () => makeResponse('', { status: 500 }),
    })

    const ghPosts = []
    const fetchImpl = async (url, init = {}) => {
      const urlStr = String(url)
      if (urlStr.startsWith('https://api.github.com/')) {
        if ((init.method || 'GET').toUpperCase() === 'POST') {
          ghPosts.push({ url: urlStr, body: JSON.parse(init.body) })
          return makeResponse({ number: 801 }, { status: 201 })
        }
        if (urlStr.includes('/issues?state=open')) {
          return makeResponse([
            // Open issue dedups L1:health-backup-fresh
            { number: 10, labels: [{ name: 'eval-canary' }], body: '<!-- eval-fp:L1:health-backup-fresh -->', created_at: '2026-12-20T00:00:00Z' },
            // Open PR dedups L1:router-health-ok (and must NOT count toward eval-canary circuit breaker)
            { number: 11, pull_request: { url: '...' }, labels: [{ name: 'eval-canary' }], body: '<!-- eval-fp:L1:router-health-ok -->', created_at: '2026-12-31T19:00:00Z' },
          ])
        }
        if (urlStr.includes('/issues?state=closed')) {
          return makeResponse([
            // Closed within 72h with MATCHING deploy sha -> dedups L1:vec-worker-ready
            { number: 12, labels: [{ name: 'eval-canary' }], closed_at: closedRecent, created_at: '2026-12-20T00:00:00Z', body: '<!-- eval-fp:L1:vec-worker-ready -->\n<!-- eval-sha:abc1234 -->' },
            // Closed within 72h with DIFFERENT deploy sha -> does NOT dedup L1:root-and-skill-available
            { number: 13, labels: [{ name: 'eval-canary' }], closed_at: closedRecent, created_at: '2026-12-20T00:00:00Z', body: '<!-- eval-fp:L1:root-and-skill-available -->\n<!-- eval-sha:old9999 -->' },
          ])
        }
        if (urlStr.includes('/issues/560/comments') && urlStr.includes('page=2')) {
          return makeResponse([
            // Page 2 comment on #560 dedups L1:graph-ready
            { id: 202, body: '<!-- eval-fp:L1:graph-ready -->' },
          ])
        }
        if (urlStr.includes('/issues/560/comments')) {
          return makeResponse([{ id: 201, body: 'unrelated' }], {
            headers: {
              link: '<https://api.github.com/repos/ryanthegentry/402index/issues/560/comments?per_page=100&page=2>; rel="next"',
            },
          })
        }
        if (urlStr.includes('/issues/560')) {
          return makeResponse({ number: 560, body: '<!-- eval-fp:L1:allowlist-expired:L1:already-noted -->' })
        }
      }
      return baseFetch(url, init)
    }

    const res = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [
        { fingerprint: 'L1:already-noted', reason: 'old', review_by: '2026-12-01' },
        { fingerprint: 'L1:new-expired', reason: 'old2', review_by: '2026-12-01' },
      ],
      confirmRetries: 1,
      confirmDelayMs: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl,
      nowFn: () => nowMs,
      sleepFn: async () => {},
    })

    // Only L1:root-and-skill-available should survive dedup for standalone issue, and only L1:allowlist-expired:L1:new-expired for #560 comment
    assert.equal(ghPosts.length, 2)
    const issuePost = ghPosts.find(p => p.url.endsWith('/issues'))
    const commentPost = ghPosts.find(p => p.url.endsWith('/issues/560/comments'))

    assert.ok(issuePost, 'expected standalone issue POST')
    assert.deepEqual(issuePost.body.labels, ['ready-for-red-team', 'eval-canary', 'p0'])
    assert.match(issuePost.body.body, /<!-- eval-fp:L1:root-and-skill-available -->/)
    assert.match(issuePost.body.body, /<!-- eval-sha:abc1234 -->/)
    assert.ok(!issuePost.body.body.includes('L1:health-backup-fresh'))
    assert.ok(!issuePost.body.body.includes('L1:router-health-ok'))
    assert.ok(!issuePost.body.body.includes('L1:vec-worker-ready'))
    assert.ok(!issuePost.body.body.includes('L1:graph-ready'))

    assert.ok(commentPost, 'expected append-only comment POST on #560')
    assert.match(commentPost.body.body, /<!-- eval-fp:L1:allowlist-expired:L1:new-expired -->/)
    assert.ok(!commentPost.body.body.includes('L1:already-noted'))
    assert.equal(res.filing.circuit_breaker_tripped, false)
    assert.equal(res.filing.daily_cap_reached, false)
  })

  it('enforces PR-filtered circuit breaker (>= 3 open eval-canary issues) and daily cap (>= 2 in 24h) plus coalescing & P1 label routing', async () => {
    const nowMs = Date.parse('2026-12-31T20:00:00.000Z')
    const { fetchImpl: baseFetch } = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 100,
        vec_available: true,
        vec_worker: { enabled: true, ready: false, count: 0 },
        graph: { enabled: true, ready: false },
        backup: healthyBackup(),
      },
    })

    // Case A: 2 open eval-canary issues + 5 open eval-canary PRs -> NOT tripped, coalesces both P1s into 1 issue with p1 label
    const postsA = []
    const fetchA = async (url, init = {}) => {
      const urlStr = String(url)
      if (urlStr.startsWith('https://api.github.com/')) {
        if ((init.method || 'GET').toUpperCase() === 'POST') {
          postsA.push({ url: urlStr, body: JSON.parse(init.body) })
          return makeResponse({ number: 901 }, { status: 201 })
        }
        if (urlStr.includes('/issues?state=open')) {
          return makeResponse([
            { number: 1, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-20T00:00:00Z' },
            { number: 2, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-20T00:00:00Z' },
            { number: 3, pull_request: {}, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-31T19:00:00Z' },
            { number: 4, pull_request: {}, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-31T19:00:00Z' },
            { number: 5, pull_request: {}, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-31T19:00:00Z' },
          ])
        }
        if (urlStr.includes('/issues/560/comments')) return makeResponse([])
        if (urlStr.includes('/issues/560')) return makeResponse({ number: 560, body: '' })
        return makeResponse([])
      }
      return baseFetch(url, init)
    }

    const resA = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 1,
      confirmDelayMs: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl: fetchA,
      nowFn: () => nowMs,
      sleepFn: async () => {},
    })
    assert.equal(resA.exitCode, 1)
    assert.equal(resA.filing.circuit_breaker_tripped, false)
    assert.equal(resA.filing.daily_cap_reached, false)
    assert.equal(postsA.length, 1)
    assert.deepEqual(postsA[0].body.labels, ['ready-for-red-team', 'eval-canary', 'p1'])
    assert.match(postsA[0].body.body, /<!-- eval-fp:L1:vec-worker-ready -->/)
    assert.match(postsA[0].body.body, /<!-- eval-fp:L1:graph-ready -->/)
    assert.ok(!postsA[0].body.body.includes('<!-- eval-sha:'), 'no eval-sha marker when deploy SHA not exposed')

    // Case B: 3 open eval-canary issues -> circuit breaker trips
    const postsB = []
    const fetchB = async (url, init = {}) => {
      const urlStr = String(url)
      if (urlStr.startsWith('https://api.github.com/')) {
        if ((init.method || 'GET').toUpperCase() === 'POST') {
          postsB.push(urlStr)
          return makeResponse({ number: 902 }, { status: 201 })
        }
        if (urlStr.includes('/issues?state=open')) {
          return makeResponse([
            { number: 1, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-20T00:00:00Z' },
            { number: 2, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-20T00:00:00Z' },
            { number: 3, labels: [{ name: 'eval-canary' }], body: '', created_at: '2026-12-20T00:00:00Z' },
          ])
        }
        if (urlStr.includes('/issues/560/comments')) return makeResponse([])
        if (urlStr.includes('/issues/560')) return makeResponse({ number: 560, body: '' })
        return makeResponse([])
      }
      return baseFetch(url, init)
    }

    const resB = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 1,
      confirmDelayMs: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl: fetchB,
      nowFn: () => nowMs,
      sleepFn: async () => {},
    })
    assert.equal(resB.filing.circuit_breaker_tripped, true)
    assert.equal(postsB.length, 0)

    // Case C: 2 closed eval-canary issues created within 24h -> daily cap reached
    const recentCreated = new Date(nowMs - 3600_000).toISOString()
    const postsC = []
    const fetchC = async (url, init = {}) => {
      const urlStr = String(url)
      if (urlStr.startsWith('https://api.github.com/')) {
        if ((init.method || 'GET').toUpperCase() === 'POST') {
          postsC.push(urlStr)
          return makeResponse({ number: 903 }, { status: 201 })
        }
        if (urlStr.includes('/issues?state=closed')) {
          return makeResponse([
            { number: 21, labels: [{ name: 'eval-canary' }], body: '', created_at: recentCreated, closed_at: '2026-12-20T00:00:00Z' },
            { number: 22, labels: [{ name: 'eval-canary' }], body: '', created_at: recentCreated, closed_at: '2026-12-20T00:00:00Z' },
          ])
        }
        if (urlStr.includes('/issues/560/comments')) return makeResponse([])
        if (urlStr.includes('/issues/560')) return makeResponse({ number: 560, body: '' })
        return makeResponse([])
      }
      return baseFetch(url, init)
    }

    const resC = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 1,
      confirmDelayMs: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl: fetchC,
      nowFn: () => nowMs,
      sleepFn: async () => {},
    })
    assert.equal(resC.filing.daily_cap_reached, true)
    assert.equal(postsC.length, 0)
  })

  it('formatMarkdownSummary renders a clean Markdown report and scripts/evals/allowlist.json is valid empty JSON array', () => {
    const raw = fs.readFileSync(new URL('../scripts/evals/allowlist.json', import.meta.url), 'utf8')
    assert.deepEqual(JSON.parse(raw), [])

    const md = formatMarkdownSummary({
      timestamp: '2026-12-31T20:00:00.000Z',
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      exitCode: 0,
      checks: [
        { id: 'L1:health-ok', severity: 'P0', status: 'pass', detail: 'ok' },
      ],
      p2Findings: [],
      filing: { attempted: false },
    })
    assert.match(md, /L1:health-ok/)
    assert.match(md, /PASS/i)
  })

  it('evaluateAllowlist and applyHysteresis exported helpers work standalone', () => {
    const { activeMap, expiredEntries } = evaluateAllowlist([
      { fingerprint: 'L1:graph-ready', reason: 'active', review_by: '2027-01-01' },
      { fingerprint: 'L1:vec-worker-ready', reason: 'expired', review_by: '2026-12-01' },
    ], '2026-12-31')
    assert.equal(activeMap.has('L1:graph-ready'), true)
    assert.equal(expiredEntries.length, 1)
    assert.equal(expiredEntries[0].fingerprint, 'L1:vec-worker-ready')

    const hyst = applyHysteresis(
      [{ id: 'L1:health-ok', severity: 'P0', status: 'fail', failedRetry: false }],
      [],
      { version: 1, streaks: { 'L1:health-ok': { consecutive_failures: 1 } } },
      { hasStateFile: true, confirmRetries: 0, nowIso: '2026-12-31T20:00:00.000Z' },
    )
    assert.equal(hyst.nextState.streaks['L1:health-ok'].consecutive_failures, 2)
    assert.equal(hyst.confirmedChecks.length, 1)
  })

  it('falls back to www.l402apps.com when services?limit=1 has no valid URL and honors --probe-host override', async () => {
    const fallbackFixtures = makeHealthyFixtures({
      servicesLimit1: { services: [{ id: 'svc-001', url: 'not-a-url' }] },
    })
    const resFallback = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      confirmRetries: 0,
      fetchImpl: fallbackFixtures.fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(resFallback.probeHost, 'www.l402apps.com')
    assert.ok(
      fallbackFixtures.calls.some(c => c.url === `${BASE_URL}/api/v1/services?q=www.l402apps.com&limit=5`),
      'expected fallback probe host www.l402apps.com in hostname query',
    )

    const overrideFixtures = makeHealthyFixtures()
    const resOverride = await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [],
      probeHost: 'custom-host.example.test',
      confirmRetries: 0,
      fetchImpl: overrideFixtures.fetchImpl,
      nowFn: () => Date.parse('2026-12-31T20:00:00.000Z'),
      sleepFn: async () => {},
    })
    assert.equal(resOverride.probeHost, 'custom-host.example.test')
    assert.ok(
      overrideFixtures.calls.some(c => c.url === `${BASE_URL}/api/v1/services?q=custom-host.example.test&limit=5`),
      'expected --probe-host override in hostname query',
    )
  })

  it('72h closed-issue dedup without deploy SHA suppresses recent (<72h) and allows stale (>72h), and never sends PATCH to #560', async () => {
    const nowMs = Date.parse('2026-12-31T20:00:00.000Z')
    const closed2hAgo = new Date(nowMs - 2 * 3600_000).toISOString()
    const closed80hAgo = new Date(nowMs - 80 * 3600_000).toISOString()

    const { fetchImpl: baseFetch } = makeHealthyFixtures({
      healthBody: {
        status: 'ok',
        total_endpoints: 100,
        vec_available: true,
        vec_worker: { enabled: true, ready: false, count: 0 },
        graph: { enabled: true, ready: false },
        backup: healthyBackup(),
      },
    })

    const ghMethods = []
    const ghPosts = []
    const fetchImpl = async (url, init = {}) => {
      const urlStr = String(url)
      const method = (init.method || 'GET').toUpperCase()
      if (urlStr.startsWith('https://api.github.com/')) {
        ghMethods.push({ method, url: urlStr })
        if (method === 'POST') {
          ghPosts.push({ url: urlStr, body: JSON.parse(init.body) })
          return makeResponse({ number: 950, id: 1234 }, { status: 201 })
        }
        if (urlStr.includes('/issues?state=closed')) {
          return makeResponse([
            { number: 31, labels: [{ name: 'eval-canary' }], closed_at: closed2hAgo, created_at: '2026-12-20T00:00:00Z', body: '<!-- eval-fp:L1:vec-worker-ready -->' },
            { number: 32, labels: [{ name: 'eval-canary' }], closed_at: closed80hAgo, created_at: '2026-12-20T00:00:00Z', body: '<!-- eval-fp:L1:graph-ready -->' },
          ])
        }
        if (urlStr.includes('/issues/560/comments')) return makeResponse([])
        if (urlStr.includes('/issues/560')) return makeResponse({ number: 560, body: '' })
        return makeResponse([])
      }
      return baseFetch(url, init)
    }

    await runCanary({
      baseUrl: BASE_URL,
      routerUrl: ROUTER_URL,
      allowlist: [
        { fingerprint: 'L1:expired-p2-check', reason: 'stale', review_by: '2026-12-01' },
      ],
      confirmRetries: 1,
      confirmDelayMs: 0,
      fileIssues: true,
      githubToken: 'test-synthetic-token',
      fetchImpl,
      nowFn: () => nowMs,
      sleepFn: async () => {},
    })

    assert.equal(ghMethods.some(m => m.method === 'PATCH'), false, 'MUST NEVER PATCH #560 or any issue')
    const issuePost = ghPosts.find(p => p.url.endsWith('/issues'))
    assert.ok(issuePost, 'expected standalone issue for L1:graph-ready (closed >72h ago)')
    assert.match(issuePost.body.body, /<!-- eval-fp:L1:graph-ready -->/)
    assert.ok(!issuePost.body.body.includes('L1:vec-worker-ready'), 'closed <72h ago without deploy SHA must be deduped')

    const commentPost = ghPosts.find(p => p.url.endsWith('/issues/560/comments'))
    assert.ok(commentPost, 'expected append-only comment on #560 for P2')
  })
})
