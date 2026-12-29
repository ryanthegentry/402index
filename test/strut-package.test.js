import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as nodeModule from 'node:module'
import yaml from 'js-yaml'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const PKG_DIR = join(ROOT, 'packages', 'strut')

const ALLOWED_TOP_DIRS = new Set(['workflows', 'steps', 'concepts', 'apps', 'graph'])
const ALLOWED_MANIFEST_KEYS = new Set([
  'package',
  'version',
  'description',
  'license',
  'requires',
  'job',
  'provides',
  'schedules',
  'maxRunCostUsd',
  'on',
  'calls',
  'private',
  'bundle',
])
const PACKAGE_NAME_RE = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/

function walkPackageFiles(dir, rel = '') {
  const out = []
  for (const entry of readdirSync(rel ? join(dir, rel) : dir, { withFileTypes: true })) {
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    const stat = lstatSync(join(dir, relPath))
    assert.ok(!stat.isSymbolicLink(), `Package must not contain symlinks: ${relPath}`)
    assert.ok(!entry.name.startsWith('.'), `Package must not contain dotfiles: ${relPath}`)
    if (entry.isDirectory()) {
      out.push(...walkPackageFiles(dir, relPath))
    } else if (entry.isFile()) {
      out.push(relPath)
    } else {
      assert.fail(`Non-regular file in package: ${relPath}`)
    }
  }
  return out.sort()
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|\s)\/\/[^\n]*/g, (_m, lead) => lead)
}

function parseFrontMatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  assert.ok(m, 'Concept file must start with YAML front matter delimited by ---')
  const meta = yaml.load(m[1])
  const body = text.slice(m[0].length).trim()
  return { meta, body }
}

describe('Strut package (index402/market) manifest and layout', () => {
  const files = walkPackageFiles(PKG_DIR)

  it('contains only valid Strut package files and folders (no README, package.json, or tests)', () => {
    const topFiles = files.filter((f) => !f.includes('/'))
    assert.deepEqual(topFiles, ['strut.yaml'])

    const topDirs = [...new Set(files.filter((f) => f.includes('/')).map((f) => f.slice(0, f.indexOf('/'))))].sort()
    for (const dir of topDirs) {
      assert.ok(ALLOWED_TOP_DIRS.has(dir), `Unknown top-level Strut directory: ${dir}/`)
    }
    assert.deepEqual(topDirs, ['concepts', 'steps', 'workflows'])

    assert.deepEqual(files, [
      'concepts/402index.md',
      'steps/_client.ts',
      'steps/categories.ts',
      'steps/detail.ts',
      'steps/search.ts',
      'steps/stats.ts',
      'strut.yaml',
      'workflows/discover.yaml',
    ])
  })

  it('has a strict, zero-config strut.yaml manifest with valid job.tools', () => {
    const manifest = yaml.load(readFileSync(join(PKG_DIR, 'strut.yaml'), 'utf8'))
    assert.ok(manifest && typeof manifest === 'object' && !Array.isArray(manifest))

    for (const key of Object.keys(manifest)) {
      assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `Unrecognized strut.yaml key: ${key}`)
    }

    assert.equal(manifest.package, 'index402/market')
    assert.match(manifest.package, PACKAGE_NAME_RE)
    assert.equal(manifest.version, '0.1.0')
    assert.equal(manifest.license, 'MIT')
    assert.ok(typeof manifest.description === 'string' && manifest.description.length > 10)
    assert.equal(manifest.requires, undefined, 'Package must require zero secrets or binaries')

    assert.ok(manifest.job && typeof manifest.job === 'object')
    assert.deepEqual(Object.keys(manifest.job), ['tools'])
    assert.deepEqual(manifest.job.tools, ['search', 'detail', 'categories', 'stats'])

    const ownSteps = new Set(
      files
        .filter((f) => f.startsWith('steps/') && f.endsWith('.ts') && !f.slice(6).startsWith('_'))
        .map((f) => f.slice(6, -3)),
    )
    for (const tool of manifest.job.tools) {
      assert.ok(ownSteps.has(tool), `job.tools entry "${tool}" must be one of the package's own steps`)
    }
  })

  it('passes Strut static step lint rules across every step and helper file', () => {
    const riskyImportRe = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](?:node:)?(child_process|fs|fs\/promises|net|http|https|http2|dns|tls|dgram|worker_threads|vm|cluster)["']/
    const envRe = /\bprocess\.env\b/
    const fetchRe = /(?<![.\w$])fetch\s*\(/
    const serviceRe = /\bservices!?\s*(?:\?\.|\.)\s*([A-Za-z_$][\w$]*)/g
    const visitorServices = new Set(['http', 'secrets', 'graph', 'runs', 'people', 'dataDir'])

    for (const rel of files.filter((f) => f.startsWith('steps/') && f.endsWith('.ts'))) {
      const raw = readFileSync(join(PKG_DIR, rel), 'utf8')
      const stripped = stripComments(raw)
      assert.ok(!riskyImportRe.test(stripped), `${rel} imports a restricted Node module`)
      assert.ok(!envRe.test(stripped), `${rel} reads process.env`)
      assert.ok(!fetchRe.test(stripped), `${rel} calls global fetch instead of ctx.services.http`)

      for (const m of stripped.matchAll(serviceRe)) {
        assert.ok(
          visitorServices.has(m[1]),
          `${rel} matches services.${m[1]} which Strut's servicesPastVisitor would flag`,
        )
      }

      if (!rel.startsWith('steps/_')) {
        const expectedType = `index402/market/${rel.slice(6, -3)}`
        assert.ok(raw.includes(`type: "${expectedType}"`), `${rel} must declare type "${expectedType}"`)
        assert.ok(raw.includes('effect: "read"'), `${rel} must declare effect: "read"`)
        assert.ok(raw.includes('from "strut"'), `${rel} must import defineStep and z from "strut"`)
      }
    }
  })
})

describe('Strut workflow (workflows/discover.yaml)', () => {
  const raw = readFileSync(join(PKG_DIR, 'workflows', 'discover.yaml'), 'utf8')
  const doc = yaml.load(raw)

  it('parses cleanly with matching path name and no unquoted templates', () => {
    assert.ok(!JSON.stringify(doc).includes('[object Object]'), 'Workflow YAML contains an unquoted template')
    assert.equal(doc.name, 'index402/market/discover')
    assert.ok(typeof doc.description === 'string' && doc.description.length > 10)
  })

  it('declares valid Strut input block fields', () => {
    assert.ok(doc.input && typeof doc.input === 'object')
    assert.equal(doc.input.q.type, 'string')
    assert.notEqual(doc.input.q.required, false)
    assert.equal(doc.input.protocol.type, 'string')
    assert.equal(doc.input.protocol.required, false)
    assert.equal(doc.input.max_price_usd.type, 'number')
    assert.equal(doc.input.max_price_usd.required, false)
    assert.equal(doc.input.limit.type, 'number')
    assert.equal(doc.input.limit.default, 10)
  })

  it('runs search and stats in parallel and packs deterministically with zero LLM steps', () => {
    assert.ok(Array.isArray(doc.steps) && doc.steps.length === 3)
    const [matches, market, result] = doc.steps

    assert.equal(matches.id, 'matches')
    assert.equal(matches.type, 'search')
    assert.deepEqual(matches.depends, [])

    assert.equal(market.id, 'market')
    assert.equal(market.type, 'stats')
    assert.deepEqual(market.depends, [])

    assert.equal(result.id, 'result')
    assert.equal(result.type, 'pack')
    assert.deepEqual(result.depends, ['matches', 'market'])

    for (const s of doc.steps) {
      assert.ok(!['llm', 'agent', 'decide', 'image'].includes(s.type), `Workflow must not include LLM step "${s.type}"`)
    }
  })
})

describe('Strut Concept page (concepts/402index.md)', () => {
  const raw = readFileSync(join(PKG_DIR, 'concepts', '402index.md'), 'utf8')
  const { meta, body } = parseFrontMatter(raw)

  it('has valid new-form Concept front matter parented under Job', () => {
    assert.equal(meta.name, '402index')
    assert.ok(typeof meta.description === 'string' && meta.description.length > 10)
    assert.deepEqual(meta.parents, ['Job'])
    assert.deepEqual(Object.keys(meta).sort(), ['description', 'name', 'parents'])
  })

  it('documents all tools, discover workflow, and direct payment handoff rules without hedging or slop', () => {
    for (const token of [
      'index402_market_search',
      'index402_market_detail',
      'index402_market_categories',
      'index402_market_stats',
      'index402/market/discover',
      'lightning_ready',
      'lightning_via_sibling',
      'needs_bridge',
    ]) {
      assert.ok(body.includes(token), `Concept body must reference ${token}`)
    }

    const bannedPatterns = [
      /\bmight\b/i,
      /\bcould potentially\b/i,
      /\bnote that\b/i,
      /\bkeep in mind\b/i,
      /\bcaveat\b/i,
      /\bcomprehensive\b/i,
      /\brobust\b/i,
      /\bseamless\b/i,
      /\bpowerful\b/i,
      /\bleverage\b/i,
      /\bstreamline\b/i,
      /\bsuccessfully\b/i,
    ]
    for (const re of bannedPatterns) {
      assert.ok(!re.test(raw), `Concept page must not match banned tone pattern ${re}`)
    }
  })
})

// ── Runtime execution tests for TypeScript helpers and steps ───────────────
// Uses Node's built-in stripTypeScriptTypes (Node >= 22.6). Runs locally on
// Node 22 and in CI on Node 24; skipped cleanly on Node 20.
const hasStripTypes = typeof nodeModule.stripTypeScriptTypes === 'function'

async function loadPackageRuntime() {
  const clientSrc = readFileSync(join(PKG_DIR, 'steps', '_client.ts'), 'utf8')
  const clientJs = nodeModule.stripTypeScriptTypes(clientSrc)
  const clientUrl = `data:text/javascript;base64,${Buffer.from(clientJs).toString('base64')}`

  // Minimal runtime-compatible `strut` stub so step modules load in root CI without zod.
  const strutStubJs = `
function chain() {
  const obj = {
    trim() { return this; },
    min() { return this; },
    max() { return this; },
    int() { return this; },
    nonnegative() { return this; },
    nullable() { return this; },
    optional() { return this; },
    default() { return this; },
    describe() { return this; },
  };
  return obj;
}
export const z = {
  object() { return chain(); },
  string() { return chain(); },
  number() { return chain(); },
  boolean() { return chain(); },
  array() { return chain(); },
  enum() { return chain(); },
  unknown() { return chain(); },
  preprocess() { return chain(); },
};
export function defineStep(def) { return def; }
`
  const strutUrl = `data:text/javascript;base64,${Buffer.from(strutStubJs).toString('base64')}`

  const loadStep = async (name) => {
    const tsSrc = readFileSync(join(PKG_DIR, 'steps', `${name}.ts`), 'utf8')
    const jsSrc = nodeModule
      .stripTypeScriptTypes(tsSrc)
      .replace(/from\s+["']strut["']/g, `from ${JSON.stringify(strutUrl)}`)
      .replace(/from\s+["']\.\/_client\.ts["']/g, `from ${JSON.stringify(clientUrl)}`)
    const modUrl = `data:text/javascript;base64,${Buffer.from(jsSrc).toString('base64')}`
    return import(modUrl)
  }

  const client = await import(clientUrl)
  const search = await loadStep('search')
  const detail = await loadStep('detail')
  const categories = await loadStep('categories')
  const stats = await loadStep('stats')
  return { client, search, detail, categories, stats }
}

/** Build a Strut-compatible ctx.services.http wrapper around a mocked fetch function. */
function makeHttpFromFetch(mockFetch) {
  return async (url, opts = {}) => {
    const res = await mockFetch(url, opts)
    const text = await res.text()
    let body = text
    try {
      body = JSON.parse(text)
    } catch {
      // keep raw text
    }
    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: res.headers ?? { 'content-type': 'application/json' },
      body,
    }
  }
}

describe('Strut package runtime behavior (client + steps)', { skip: !hasStripTypes }, () => {
  let rt

  it('loads _client.ts and all four steps cleanly', async () => {
    rt = await loadPackageRuntime()
    assert.equal(rt.search.default.type, 'index402/market/search')
    assert.equal(rt.detail.default.type, 'index402/market/detail')
    assert.equal(rt.categories.default.type, 'index402/market/categories')
    assert.equal(rt.stats.default.type, 'index402/market/stats')
  })

  it('pins all API URLs strictly to https://402index.io/api/v1/*', async () => {
    rt ??= await loadPackageRuntime()
    const { buildApiUrl } = rt.client

    assert.equal(
      buildApiUrl('/api/v1/services', { q: 'btc', limit: 5, empty: '', undef: undefined }),
      'https://402index.io/api/v1/services?q=btc&limit=5',
    )

    const rejected = [
      'https://evil.example/api/v1/services',
      'http://402index.io/api/v1/services',
      '//evil.example/api/v1/services',
      '/api/v1/../admin',
      '/api/v2/services',
      '/health',
      '/api/v1\\evil',
      '',
    ]
    for (const bad of rejected) {
      assert.throws(() => buildApiUrl(bad), /Refused/, `Expected buildApiUrl(${JSON.stringify(bad)}) to throw`)
    }
  })

  it('classifies payment_fit and payment readiness across direct L402, siblings, and cross-rail', async () => {
    rt ??= await loadPackageRuntime()
    const { classifyPaymentFit, classifyPaymentReadiness } = rt.client

    assert.equal(classifyPaymentFit('L402'), 'lightning_ready')
    assert.equal(classifyPaymentReadiness('L402'), 'direct_lightning')

    assert.equal(classifyPaymentFit('x402', { related_protocols: ['L402'] }), 'lightning_via_sibling')
    assert.equal(classifyPaymentReadiness('x402', { related_protocols: ['L402'] }), 'direct_lightning')

    assert.equal(classifyPaymentFit('MPP', { related_protocols: '["x402","L402"]' }), 'lightning_via_sibling')
    assert.equal(
      classifyPaymentFit('x402', { related_services: [{ protocol: 'L402' }] }),
      'lightning_via_sibling',
    )

    assert.equal(classifyPaymentFit('x402', { related_protocols: ['MPP'] }), 'needs_bridge')
    assert.equal(classifyPaymentReadiness('x402', { related_protocols: ['MPP'] }), 'requires_cross_rail_bridge')

    assert.equal(classifyPaymentFit('MPP', { related_protocols: [] }), 'needs_bridge')
    assert.equal(classifyPaymentReadiness('MPP'), 'requires_cross_rail_bridge')
  })

  it('retries once on 5xx, never retries 4xx, and sends User-Agent and timeout', async () => {
    rt ??= await loadPackageRuntime()
    const { fetchIndexJson, USER_AGENT, REQUEST_TIMEOUT_MS } = rt.client

    // Missing http capability fails cleanly
    await assert.rejects(() => fetchIndexJson({}, '/api/v1/health'), /ctx\.services\.http/)

    // 503 then 200 succeeds on second attempt
    const calls = []
    const retryHttp = makeHttpFromFetch(async (url, opts) => {
      calls.push({ url, opts })
      if (calls.length === 1) {
        return { status: 503, text: async () => JSON.stringify({ error: 'Upstream busy' }) }
      }
      return { status: 200, text: async () => JSON.stringify({ ok: true }) }
    })
    const recovered = await fetchIndexJson({ services: { http: retryHttp } }, '/api/v1/health', { retryDelayMs: 1 })
    assert.deepEqual(recovered, { ok: true })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].url, 'https://402index.io/api/v1/health')
    assert.equal(calls[0].opts.headers['user-agent'], USER_AGENT)
    assert.equal(calls[0].opts.timeout, REQUEST_TIMEOUT_MS)

    // Persistent 502 fails after 2 attempts
    let fiveXXCount = 0
    const fail502Http = makeHttpFromFetch(async () => {
      fiveXXCount++
      return { status: 502, text: async () => JSON.stringify({ message: 'Bad Gateway' }) }
    })
    await assert.rejects(
      () => fetchIndexJson({ services: { http: fail502Http } }, '/api/v1/health', { retryDelayMs: 1 }),
      /unavailable after 2 attempts \(HTTP 502\): Bad Gateway/,
    )
    assert.equal(fiveXXCount, 2)

    // 404 never retries
    let four04Count = 0
    const fail404Http = makeHttpFromFetch(async () => {
      four04Count++
      return { status: 404, text: async () => JSON.stringify({ error: 'Service not found' }) }
    })
    await assert.rejects(
      () => fetchIndexJson({ services: { http: fail404Http } }, '/api/v1/services/missing', {
        retryDelayMs: 1,
        notFoundLabel: 'Service "missing"',
      }),
      /Service "missing" not found on 402index\.io \(HTTP 404\)/,
    )
    assert.equal(four04Count, 1)

    // Non-JSON response rejected cleanly
    const htmlHttp = makeHttpFromFetch(async () => ({
      status: 200,
      text: async () => '<html>oops</html>',
    }))
    await assert.rejects(
      () => fetchIndexJson({ services: { http: htmlHttp } }, '/api/v1/health'),
      /non-JSON response/,
    )
  })

  it('search step builds verified query by default and shapes payment_fit + protocol counts', async () => {
    rt ??= await loadPackageRuntime()
    const seenUrls = []
    const http = makeHttpFromFetch(async (url) => {
      seenUrls.push(url)
      return {
        status: 200,
        text: async () => JSON.stringify({
          total: 42,
          limit: 10,
          offset: 0,
          services: [
            {
              id: 'svc-l402',
              name: 'Lightning Search',
              description: 'A'.repeat(300),
              url: 'https://api.example/search',
              protocol: 'L402',
              price_usd: null,
              price_sats: 25,
              health_status: 'healthy',
              uptime_30d: 0.99,
              latency_p50_ms: 420,
              related_protocols: [],
            },
            {
              id: 'svc-sibling',
              name: 'Dual Rail Feed',
              description: 'Supports x402 and L402',
              url: 'https://api.example/feed',
              protocol: 'x402',
              price_usd: 0.01,
              price_sats: null,
              health_status: 'healthy',
              uptime_30d: 1,
              latency_p50_ms: 310,
              x402_payment_valid: 1,
              related_protocols: ['L402'],
            },
            {
              id: 'svc-mpp',
              name: 'Card Only API',
              description: 'MPP endpoint',
              url: 'https://api.example/mpp',
              protocol: 'MPP',
              price_usd: 0.05,
              price_sats: null,
              health_status: 'healthy',
              uptime_30d: 0.95,
              latency_p50_ms: 610,
              related_protocols: ['x402'],
            },
          ],
        }),
      }
    })

    const out = await rt.search.default.run({ q: 'market', limit: 10, offset: 0 }, { services: { http } })
    assert.equal(seenUrls.length, 1)
    assert.ok(seenUrls[0].includes('q=market'))
    assert.ok(seenUrls[0].includes('verified=true'))
    assert.equal(out.total, 42)
    assert.equal(out.returned, 3)
    assert.deepEqual(out.protocol_counts, { L402: 1, x402: 1, MPP: 1 })
    assert.deepEqual(out.payment_fit_counts, {
      lightning_ready: 1,
      lightning_via_sibling: 1,
      needs_bridge: 1,
    })
    assert.equal(out.services[0].payment_fit, 'lightning_ready')
    assert.equal(out.services[0].verified, true)
    assert.ok(out.services[0].description.length <= 240)
    assert.equal(out.services[0].uptime, 0.99)
    assert.equal(out.services[0].latency_ms, 420)
    assert.equal(out.services[1].payment_fit, 'lightning_via_sibling')
    assert.equal(out.services[2].payment_fit, 'needs_bridge')

    // Explicit health: "down" should not force verified=true
    await rt.search.default.run({ health: 'down', limit: 5, offset: 0 }, { services: { http } })
    assert.ok(!seenUrls[1].includes('verified=true'))
    assert.ok(seenUrls[1].includes('health=down'))
  })

  it('detail step fetches /api/v1/services/:id, parses schemas, and detects L402 siblings', async () => {
    rt ??= await loadPackageRuntime()
    let calledUrl = ''
    const http = makeHttpFromFetch(async (url) => {
      calledUrl = url
      return {
        status: 200,
        text: async () => JSON.stringify({
          id: 'svc-123',
          name: 'Weather API',
          description: 'Forecast endpoint',
          url: 'https://weather.example/v1/forecast',
          http_method: 'GET',
          protocol: 'x402',
          price_usd: 0.005,
          price_sats: null,
          payment_asset: 'USDC',
          payment_network: 'Base',
          category: 'data/weather',
          provider: 'WeatherCo',
          health_status: 'healthy',
          uptime_30d: 0.995,
          latency_p50_ms: 280,
          reliability_score: 92,
          last_checked: '2026-12-29 01:00:00',
          x402_payment_valid: 1,
          domain_verified: 1,
          input_schema: '{"type":"http","queryParams":{"city":"Austin"}}',
          output_schema: '{"type":"json"}',
          health_checks: [
            { status: 'healthy', error_message: null },
            { status: 'down', error_message: 'timeout after 5s' },
          ],
          related_services: [
            {
              id: 'svc-123-l402',
              protocol: 'L402',
              health_status: 'healthy',
              price_usd: null,
              price_sats: 10,
              payment_asset: 'BTC',
              payment_network: 'Lightning',
              uptime_30d: 1,
              latency_p50_ms: 250,
            },
          ],
        }),
      }
    })

    const out = await rt.detail.default.run({ id: 'svc-123' }, { services: { http } })
    assert.equal(calledUrl, 'https://402index.io/api/v1/services/svc-123')
    assert.equal(out.payment_fit, 'lightning_via_sibling')
    assert.equal(out.domain_verified, true)
    assert.equal(out.verified, true)
    assert.deepEqual(out.input_schema, { type: 'http', queryParams: { city: 'Austin' } })
    assert.deepEqual(out.health_summary, {
      recent_checks: 2,
      healthy_checks: 1,
      last_error: 'timeout after 5s',
    })
    assert.equal(out.related_services.length, 1)
    assert.equal(out.related_services[0].id, 'svc-123-l402')
  })

  it('categories step sorts by total descending and toggles subcategories', async () => {
    rt ??= await loadPackageRuntime()
    const http = makeHttpFromFetch(async () => ({
      status: 200,
      text: async () => JSON.stringify({
        categories: {
          ai: { L402: 10, x402: 200, MPP: 30, total: 240, subcategories: { vision: { L402: 2, x402: 40, MPP: 5, total: 47 } } },
          data: { L402: 70, x402: 8000, MPP: 1200, total: 9270, subcategories: { markets: { L402: 0, x402: 77, MPP: 4, total: 81 } } },
        },
      }),
    }))

    const compact = await rt.categories.default.run({ include_subcategories: false, limit: 1 }, { services: { http } })
    assert.equal(compact.total_categories, 2)
    assert.equal(compact.categories.length, 1)
    assert.equal(compact.categories[0].name, 'data')
    assert.equal(compact.categories[0].subcategories, undefined)

    const full = await rt.categories.default.run({ include_subcategories: true, limit: 10 }, { services: { http } })
    assert.equal(full.categories.length, 2)
    assert.equal(full.categories[0].subcategories[0].name, 'markets')
  })

  it('stats step calls /api/v1/health and computes Lightning vs cross-rail shares', async () => {
    rt ??= await loadPackageRuntime()
    let calledUrl = ''
    const http = makeHttpFromFetch(async (url) => {
      calledUrl = url
      return {
        status: 200,
        text: async () => JSON.stringify({
          status: 'ok',
          total_endpoints: 100000,
          distinct_services: 5700,
          distinct_providers: 4300,
          by_protocol: {
            L402: { endpoints: 1500, services: 170, providers: 105 },
            x402: { endpoints: 93000, services: 5300, providers: 4000 },
            MPP: { endpoints: 5500, services: 230, providers: 195 },
          },
          by_health: { healthy: 79000, degraded: 8500, down: 1500, unknown: 11000 },
          stats_computed_at: '2026-12-29T04:00:00.000Z',
        }),
      }
    })

    const out = await rt.stats.default.run({}, { services: { http } })
    assert.equal(calledUrl, 'https://402index.io/api/v1/health')
    assert.equal(out.total_endpoints, 100000)
    assert.equal(out.total_services, 5700)
    assert.equal(out.total_providers, 4300)
    assert.equal(out.by_protocol.L402.endpoints, 1500)
    assert.equal(out.by_protocol.x402.endpoints, 93000)
    assert.equal(out.by_protocol.MPP.endpoints, 5500)
    assert.equal(out.lightning_share_pct, 1.5)
    assert.equal(out.cross_rail_share_pct, 98.5)
    assert.equal(out.by_health.healthy, 79000)
  })
})
