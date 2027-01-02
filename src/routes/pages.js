import { Router } from 'express'
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import db, { logQuery } from '../db.js'
import { queryServices, attachRelatedProtocols, PAGE_COLUMNS, API_COLUMNS } from '../queries/services.js'
import { DEFAULT_MAX_SERVICES_OFFSET, resolveMaxServicesOffset } from '../queries/service-params.js'
import { scalarParam } from '../queries/graph-search.js'
import { getCachedBtcUsdRate } from '../services/btc-price.js'
import { homePage } from '../views/home.js'
import { detailPage } from '../views/detail.js'
import { aboutPage } from '../views/about.js'
import { apiDocsPage } from '../views/api-docs.js'
import { adminPage } from '../views/admin.js'
import { demoPage } from '../views/demo.js'
import { feedXml } from '../views/feed.js'
import { opportunitiesPage } from '../views/opportunities.js'
import { verifyPage } from '../views/verify.js'
import { escapeXml } from '../views/helpers.js'
import { findOpportunities, normalizeOpportunityProtocol } from '../services/opportunities.js'
import { layout } from '../views/layout.js'
import { statsPage } from '../views/stats.js'
import { statsSimplePage } from '../views/stats-simple.js'
import { getScoreboardData, getLatencyData, getCategoryGapData } from '../services/daily-snapshot.js'
import { LISTED, NOT_QUARANTINED, isHostQuarantined } from '../services/visibility.js'
import { createStatsCache, ttlFromEnv } from '../services/stats-cache.js'
import { categoriesCache, flattenCategoryTree } from './api/health.js'
import { createReceiptKeysProxy } from './router-proxy.js'

const router = Router()

// Redirect root /openapi.json to canonical /api/v1/openapi.json
router.get('/openapi.json', (req, res) => {
  res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=3600')
  res.redirect(301, '/api/v1/openapi.json')
})

function resolveWellKnownOrigin(env = process.env) {
  const raw = typeof env?.CONSOLE_PUBLIC_URL === 'string' ? env.CONSOLE_PUBLIC_URL.trim() : ''
  if (raw) {
    try {
      const parsed = new URL(raw)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
        return parsed.origin
      }
    } catch {}
  }
  return 'https://402index.io'
}

// Express 5-safe RFC 9728 /.well-known metadata + compact JSON 404 sub-router
const wellKnownRouter = Router()
wellKnownRouter.use((_req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*')
  res.set('Cross-Origin-Resource-Policy', 'cross-origin')
  next()
})
for (const metaPath of ['/oauth-protected-resource', '/oauth-protected-resource/mcp']) {
  wellKnownRouter.options(metaPath, (_req, res) => {
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
    res.set('Access-Control-Max-Age', '86400')
    res.set('Cache-Control', 'no-store')
    return res.status(204).end()
  })
  wellKnownRouter.get(metaPath, (_req, res) => {
    const origin = resolveWellKnownOrigin()
    res.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
    res.set('Cache-Control', 'public, max-age=3600')
    return res.status(200).json({
      resource: `${origin}/mcp`,
      bearer_methods_supported: ['header'],
      resource_documentation: `${origin}/api-docs`,
      scopes_supported: ['discover', 'invoke', 'account:read', 'receipts:read'],
    })
  })
}
const receiptKeysProxy = createReceiptKeysProxy()
wellKnownRouter.all('/402index-receipt-keys.json', receiptKeysProxy)
wellKnownRouter.use((_req, res) => {
  res.set('Cache-Control', 'no-store')
  return res.status(404).json({ error: 'Not found' })
})
router.use('/.well-known', wellKnownRouter)

// robots.txt
router.get('/robots.txt', (req, res) => {
  res.set('Content-Type', 'text/plain')
  res.set('Cache-Control', 'public, max-age=86400')
  res.send(`User-agent: *
Allow: /
Disallow: /admin
Disallow: /admin/*
Disallow: /console
Disallow: /console/*
Disallow: /stats-dev

Sitemap: https://402index.io/sitemap.xml

# AI agent discovery
# See https://402index.io/llms.txt for machine-readable directory info
# See https://402index.io/api/v1/openapi.json for OpenAPI spec
`)
})

const SITEMAP_PAGE_RE = /^[1-9]\d*$/

const STATIC_SITEMAP_PAGES = [
  { loc: 'https://402index.io/', priority: '1.0' },
  { loc: 'https://402index.io/directory', priority: '1.0' },
  { loc: 'https://402index.io/stats', priority: '1.0' },
  { loc: 'https://402index.io/about', priority: '0.8' },
  { loc: 'https://402index.io/api-docs', priority: '0.8' },
  { loc: 'https://402index.io/verify', priority: '0.7' },
  { loc: 'https://402index.io/opportunities', priority: '0.7' },
  { loc: 'https://402index.io/SKILL.md', priority: '0.7' },
  { loc: 'https://402index.io/llms.txt', priority: '0.7' },
  { loc: 'https://402index.io/llms-full.txt', priority: '0.7' },
]

const SITEMAP_CORE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${STATIC_SITEMAP_PAGES.map(p =>
  `  <url><loc>${escapeXml(p.loc)}</loc><changefreq>daily</changefreq><priority>${p.priority}</priority></url>`
).join('\n')}
</urlset>`

// sitemap.xml — sharded sitemap index backed by background cache
router.get('/sitemap.xml', (req, res) => {
  const cached = sitemapCache.get()?.value
  if (!cached) {
    res.set('Retry-After', '30')
    res.set('Cache-Control', 'no-store')
    return res.status(503).send('Sitemap is warming up, retry shortly')
  }

  const sitemaps = ['  <sitemap><loc>https://402index.io/sitemap-core.xml</loc></sitemap>']
  for (let page = 1; page <= cached.totalPages; page++) {
    sitemaps.push(`  <sitemap><loc>https://402index.io/sitemap-services-${page}.xml</loc></sitemap>`)
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemaps.join('\n')}
</sitemapindex>`

  res.set('Content-Type', 'application/xml; charset=utf-8')
  res.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=300')
  res.send(xml)
})

// sitemap-core.xml — static core URLs (zero DB queries)
router.get('/sitemap-core.xml', (req, res) => {
  res.set('Content-Type', 'application/xml; charset=utf-8')
  res.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=300')
  res.send(SITEMAP_CORE_XML)
})

// sitemap-services-:page.xml — sharded service URLs sliced from background cache
router.get('/sitemap-services-:page.xml', (req, res) => {
  const rawPage = req.params.page
  if (typeof rawPage !== 'string' || !SITEMAP_PAGE_RE.test(rawPage)) {
    return res.status(404).send('Not found')
  }
  const page = Number(rawPage)
  if (!Number.isSafeInteger(page) || page < 1) {
    return res.status(404).send('Not found')
  }

  const cached = sitemapCache.get()?.value
  if (!cached) {
    res.set('Retry-After', '30')
    res.set('Cache-Control', 'no-store')
    return res.status(503).send('Sitemap is warming up, retry shortly')
  }

  if (page > cached.totalPages) {
    return res.status(404).send('Not found')
  }

  const start = (page - 1) * SITEMAP_SHARD_SIZE
  const slice = cached.entries.slice(start, start + SITEMAP_SHARD_SIZE)
  const urls = slice.map(svc => {
    const loc = `https://402index.io/service/${escapeXml(encodeURIComponent(svc.id))}`
    const lastmod = svc.lastmod ? `<lastmod>${escapeXml(svc.lastmod)}</lastmod>` : ''
    return `  <url><loc>${loc}</loc>${lastmod}<changefreq>daily</changefreq><priority>0.6</priority></url>`
  })

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`

  res.set('Content-Type', 'application/xml; charset=utf-8')
  res.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=300')
  res.send(xml)
})

// RSS feed — public, no auth, no rate limit
router.get('/feed.xml', (req, res) => {
  const { protocol, health, type } = req.query
  const opts = { protocol, health, sort: 'registered_at', order: 'desc', rawLimit: '100', rawOffset: '0' }
  const { services } = queryServices(db, opts, API_COLUMNS)

  let filtered = services
  if (type === 'new') {
    const cutoff = new Date(Date.now() - 7 * 86400000).toISOString()
    filtered = services.filter(s => s.registered_at >= cutoff)
  }

  const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : ''
  const selfUrl = `https://402index.io/feed.xml${qs}`

  res.set('Content-Type', 'application/rss+xml; charset=utf-8')
  res.set('Cache-Control', 'public, max-age=120, stale-while-revalidate=300')
  res.send(feedXml({ services: filtered, selfUrl, filters: { protocol, health, type } }))
})

// SKILL.md — agent skill for discovering and paying for APIs
router.get('/SKILL.md', (req, res) => {
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const skillPath = join(__dirname, '..', '..', 'SKILL.md')
  try {
    const content = readFileSync(skillPath, 'utf-8')
    res.set('Content-Type', 'text/markdown; charset=utf-8')
    res.set('Cache-Control', 'public, max-age=3600')
    res.send(content)
  } catch {
    res.status(404).send('SKILL.md not found')
  }
})

const LLMS_FULL_TXT = `# 402 Index — Full Machine-Readable Reference

> Protocol-agnostic directory of paid APIs (L402 + x402 + MPP) for AI agents.

Base URL: https://402index.io
Summary: https://402index.io/llms.txt
Agent Skill: https://402index.io/SKILL.md
API_SPEC: https://402index.io/api/v1/openapi.json
API_DOCS_MD: https://402index.io/api/v1/docs.md

## Recommended Agent Discovery Flow

1. Discover ranked non-template candidates via \`GET /api/v2/discover\`.
2. Route by capability with attached fallback alternatives via \`GET /api/v1/capabilities/:slug/routes\`.
3. Fetch cross-host and cross-rail fallbacks for any chosen endpoint via \`GET /api/v1/services/:id/fallbacks\`.
4. Register new L402, x402, or MPP paid endpoints via \`POST /api/v1/register\`.

## GET /api/v2/discover

Strict graph-backed multi-rail endpoint discovery for agents (excludes templates/demos by default).

Query parameters:
- \`q\` (string, alias: \`search\`): Case-insensitive text search across name, description, and URL
- \`capability\` (string): Capability slug or category name (e.g. \`finance-pricing\`, \`ai\`)
- \`protocol\` (string): Payment protocol / rail filter (\`L402\`, \`x402\`, \`MPP\`, \`both\`)
- \`max_price_usd\` (number): Maximum price per request in USD
- \`min_reliability\` (number): Minimum reliability score (0-100)
- \`include_templates\` (boolean): Include template/demo/template-cluster endpoints (default \`false\`)
- \`limit\` (integer): Maximum candidates to return (1-100, default \`20\`)

Example request:
\`\`\`
GET https://402index.io/api/v2/discover?q=weather&protocol=MPP&max_price_usd=0.05&min_reliability=80&limit=5
\`\`\`

Example response (\`200 OK\`):
\`\`\`json
{
  "candidates": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "Weather API",
      "url": "https://api.example.com/weather",
      "protocol": "MPP",
      "rails": ["MPP"],
      "category": "data/weather",
      "capabilities": ["data-weather"],
      "supply_tier": "tier1_curated",
      "health_status": "healthy",
      "price_usd": 0.002,
      "reliability_score": 96,
      "verified": true,
      "authority_score": 0.92
    }
  ],
  "total": 1,
  "limit": 5,
  "source": "graph",
  "degraded_reason": null
}
\`\`\`

## GET /api/v1/capabilities/:slug/routes

Get ranked non-template primary routes with attached fallback alternatives for a capability slug.

Query parameters:
- \`protocol\` (string): Filter by payment protocol / rail (\`L402\`, \`x402\`, \`MPP\`, \`both\`)
- \`max_price_usd\` (number): Maximum price per request in USD
- \`limit\` (integer): Maximum routes to return (1-100, default \`20\`)

Example request:
\`\`\`
GET https://402index.io/api/v1/capabilities/finance-pricing/routes?protocol=L402&max_price_usd=0.02&limit=5
\`\`\`

Example response (\`200 OK\`):
\`\`\`json
{
  "capability": "finance-pricing",
  "routes": [
    {
      "id": "550e8400-e29b-41d4-a716-446655440000",
      "name": "BTC Price API",
      "url": "https://api.example.com/btc",
      "protocol": "L402",
      "rails": ["L402"],
      "health_status": "healthy",
      "price_usd": 0.001,
      "fallbacks": [
        {
          "id": "660e8400-e29b-41d4-a716-446655440001",
          "url": "https://backup.example.com/btc",
          "protocol": "x402",
          "hops": 1,
          "priority": 1,
          "fallback_source": "capability-peer"
        }
      ]
    }
  ],
  "total": 1,
  "source": "graph",
  "degraded_reason": null
}
\`\`\`

## GET /api/v1/services/:id/fallbacks

Get ranked, deduplicated cross-host and cross-rail fallback endpoints for a specific service UUID.

Query parameters:
- \`limit\` (integer): Maximum fallback candidates to return (1-50, default \`10\`)

Example request:
\`\`\`
GET https://402index.io/api/v1/services/550e8400-e29b-41d4-a716-446655440000/fallbacks?limit=5
\`\`\`

Example response (\`200 OK\`):
\`\`\`json
{
  "service_id": "550e8400-e29b-41d4-a716-446655440000",
  "fallbacks": [
    {
      "id": "660e8400-e29b-41d4-a716-446655440001",
      "name": "Backup Weather API",
      "url": "https://backup.example.com/weather",
      "protocol": "x402",
      "health_status": "healthy",
      "price_usd": 0.003,
      "hops": 1,
      "priority": 1,
      "fallback_source": "capability-peer"
    }
  ],
  "total": 1,
  "source": "graph",
  "degraded_reason": null
}
\`\`\`

## POST /api/v1/register

Register a paid API endpoint supporting \`L402\`, \`x402\`, or \`MPP\`. The endpoint is probed live to verify a valid HTTP 402 payment challenge; dual-protocol endpoints automatically create bonus listings in \`also_registered\`.

Request body (JSON):
- \`url\` (string, required): Endpoint URL (\`http\` or \`https\`)
- \`name\` (string, required): Display name (max 200 chars)
- \`protocol\` (string, required): One of \`L402\`, \`x402\`, or \`MPP\` (case-insensitive)
- \`http_method\` (string, optional): \`GET\`, \`POST\`, \`PUT\`, or \`DELETE\` (default \`GET\`)
- \`probe_body\` (string, optional): Valid JSON string sent during probes (max 4000 chars)
- \`description\` (string, optional): Service description (max 2000 chars)
- \`price_sats\` (integer, optional): Price per request in satoshis
- \`price_usd\` (number, optional): Price per request in USD
- \`payment_asset\` (string, optional): Asset symbol (e.g. \`BTC\`, \`USDC\`)
- \`payment_network\` (string, optional): Payment network (e.g. \`Lightning\`, \`Base\`, \`Solana\`, \`Tempo\`)
- \`category\` (string, optional): Category slug (default \`uncategorized\`)
- \`provider\` (string, optional): Provider or organization name
- \`contact_email\` (string, optional): Contact email (private)

Example request:
\`\`\`
POST https://402index.io/api/v1/register
Content-Type: application/json

{
  "url": "https://api.example.com/resource",
  "name": "Example Paid API",
  "protocol": "MPP",
  "http_method": "POST",
  "probe_body": "{\\"prompt\\":\\"hello\\"}",
  "price_usd": 0.002,
  "category": "ai",
  "provider": "Example Corp"
}
\`\`\`

Example response (\`201 Created\`):
\`\`\`json
{
  "message": "Service registered and pending review. Verify your domain for instant approval.",
  "service": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "name": "Example Paid API",
    "url": "https://api.example.com/resource",
    "protocol": "MPP",
    "status": "pending"
  },
  "also_registered": [],
  "verification": {
    "protocol": "MPP",
    "httpStatus": 402
  }
}
\`\`\`

## Additional v1 Endpoints

- \`GET /api/v1/services\` — Paginated search & filter (\`protocol\`, \`category\`, \`health\`, \`source\`, \`q\`/\`search\`, \`verified\`, \`max_price_usd\`, \`payment_asset\`, \`exclude_templates\`, \`sort\`, \`order\`, \`limit\`, \`offset\`, \`cursor\`, \`l402_format\`, \`lnget_compatible\`). \`offset\` is capped at \`${DEFAULT_MAX_SERVICES_OFFSET}\` (\`1000\` for hybrid \`?q=\`/\`?search=\` without explicit \`?sort=\`). For deep catalog traversal, use keyset pagination with \`?cursor=\` (following \`next_cursor\`; incompatible with \`offset > 0\`, \`q\`, \`sort\`, or \`order\`) or bulk download \`/api/v1/catalog.jsonl.gz\`.
- \`GET /api/v1/services/:id\` — Full service details, health check history, and \`related_services\`
- \`GET /api/v1/categories\` — Category tree with per-protocol counts (\`L402\`, \`x402\`, \`MPP\`)
- \`GET /api/v1/health\` — System health, sync status, and provider counts
- \`GET /api/v1/opportunities\` — Ecosystem gap analysis. Query param: \`protocol\` (\`L402\`, \`x402\`, or \`MPP\`)
- \`GET /api/v1/catalog.jsonl.gz\` — Free pre-built gzipped NDJSON bulk catalog snapshot (preferred for full-catalog ingestion)
- \`GET /api/v1/export.csv\` — Full directory CSV export (L402 payment required; returns \`503\` with \`reason: "l402_gateway_unavailable"\` and \`catalog_url: "/api/v1/catalog.jsonl.gz"\` when the L402 gateway is unavailable)
- \`GET /feed.xml\` — RSS 2.0 feed with \`xmlns:l402="https://402index.io/ns/l402"\` namespace tags (\`<l402:endpoint>\`, \`<l402:protocol>\`, \`<l402:price>\`). Params: \`protocol\`, \`health\`, \`type=new\`

## MCP Server (\`@402index/mcp-server\`)

Tools: \`discover_services\`, \`search_services\`, \`get_service_detail\`, \`list_categories\`, \`get_directory_stats\`.
`

// llms.txt — machine-readable project summary for AI agents
router.get('/llms.txt', (req, res) => {
  // Same counts as the homepage, from its background cache (four full scans per request before).
  const s = homepageCache.get()?.value?.stats
  const indexing = s
    ? `${s.totalIndexed} endpoints (${s.l402.endpoints} L402, ${s.x402.endpoints} x402, ${s.mpp.endpoints} MPP)`
    : 'endpoint counts are being computed, retry in a minute'
  res.set('Cache-Control', s ? 'public, max-age=3600, stale-while-revalidate=300' : 'no-store')

  res.set('Content-Type', 'text/markdown; charset=utf-8')
  res.send(`# 402 Index

> Protocol-agnostic directory of paid APIs (L402 + x402 + MPP) for AI agents.

Live at: https://402index.io
Currently indexing: ${indexing}
Full reference: https://402index.io/llms-full.txt

## API

Base URL: https://402index.io/api/v1
API_SPEC: https://402index.io/api/v1/openapi.json
API_DOCS_MD: https://402index.io/api/v1/docs.md

### Agent Discovery & Routing
- GET /api/v2/discover — Strict graph-backed multi-rail discovery (excludes templates by default). Params: q (alias: search), capability, protocol, max_price_usd, min_reliability, include_templates, limit
- GET /api/v1/capabilities/:slug/routes — Ranked non-template routes with attached fallbacks for a capability. Params: protocol, max_price_usd, limit
- GET /api/v1/services/:id/fallbacks — Ranked cross-host and cross-rail fallback candidates for a service. Params: limit

### Directory, Health & Registration
- GET /api/v1/services — Search and filter endpoints. Params: protocol, category, health, source, q, payment_asset, exclude_templates, sort, order, limit, offset (<= ${DEFAULT_MAX_SERVICES_OFFSET}; <= 1000 for hybrid ?q= without explicit ?sort=), cursor (?cursor= keyset pagination following next_cursor; incompatible with offset > 0, q, sort, order), l402_format, lnget_compatible
- GET /api/v1/services/:id — Full service details with health check history
- GET /api/v1/categories — Category tree with counts
- GET /api/v1/health — System health, sync status, provider counts
- GET /api/v1/opportunities — Ecosystem gap analysis (coverage, protocol, provider gaps). Params: protocol (L402, x402, MPP)
- POST /api/v1/register — Register a paid API endpoint supporting L402, x402, or MPP (verified via live 402 probe). Required: url, name, protocol (L402, x402, MPP); optional metadata: http_method, probe_body, description, price_sats, price_usd, payment_asset, payment_network, category, provider, contact_email
- GET /api/v1/catalog.jsonl.gz — Free pre-built gzipped NDJSON bulk catalog snapshot
- GET /api/v1/export.csv — Full directory CSV export (L402 payment required; currently returns 503 with reason "l402_gateway_unavailable" and catalog_url "/api/v1/catalog.jsonl.gz" when the L402 gateway is unavailable)

## Distribution

- GET /llms-full.txt — Full machine-readable API reference with request/response examples
- GET /SKILL.md — Agent skill instructions for discovering and paying for APIs
- GET /feed.xml — RSS 2.0 feed with xmlns:l402="https://402index.io/ns/l402" tags (<l402:endpoint>, <l402:protocol>, <l402:price>). Params: protocol, health, type
- POST /api/v1/webhooks — Register for real-time notifications (HMAC-SHA256 signed)
- GET /api/v1/webhooks/:id — Check webhook status (X-Webhook-Secret header)
- DELETE /api/v1/webhooks/:id — Remove webhook (X-Webhook-Secret header)

## MCP Server

An MCP server is available for direct AI assistant integration.
Tools: discover_services, search_services, get_service_detail, list_categories, get_directory_stats
Setup: See mcp-server/ directory or npm install @402index/mcp-server

## Protocols

- L402: Lightning-native HTTP 402 paywall. Returns WWW-Authenticate header with macaroon + invoice.
- x402: Chain-agnostic HTTP 402 paywall (Base, Solana). Returns payment requirements in structured header.
- MPP: Machine Payments Protocol (Stripe/Tempo). Returns WWW-Authenticate: Payment header with intent and method.

`)
})

// llms-full.txt — full static machine-readable API reference with examples
router.get('/llms-full.txt', (req, res) => {
  res.set('Content-Type', 'text/markdown; charset=utf-8')
  res.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=300')
  res.send(LLMS_FULL_TXT)
})

// Homepage: ecosystem overview (formerly /demo)
//
// The stats are ~17 whole-table statements over the services table (365k rows, ~4-5s on the
// production volume). On 2026-12-01 running them per request held the event loop 84% of the
// time, so they are computed in the background (src/services/stats-cache.js) and every
// request reads the cached result. HOMEPAGE_STATS_TTL_MS sets the refresh interval (default
// 10 min; 0 = compute per request, as the test suite does). The same cache serves llms.txt,
// /stats and /opportunities.
export const HOMEPAGE_STATS_TTL_MS = ttlFromEnv(process.env.HOMEPAGE_STATS_TTL_MS, 10 * 60_000)

// Rowids per statement in the chunked provider scan: bounds each statement's run time.
const SCAN_CHUNK_ROWS = 20_000

/**
 * Homepage stats + probe sample. A generator: it yields between statements so a background
 * refresh gives HTTP a turn after each one (run it with runStepsSync/runStepsAsync).
 */
export function* computeHomepageStats(database = db, { chunkRows = SCAN_CHUNK_ROWS } = {}) {
  let totalIndexed = 0
  let verifiedCount = 0
  const healthMap = { healthy: 0, degraded: 0, down: 0, unknown: 0 }
  let l402Total = 0
  let l402Healthy = 0
  let x402Total = 0
  let x402Verified = 0
  let x402Healthy = 0
  let mppTotal = 0
  let mppHealthy = 0
  let mppGatewayTotal = 0
  let mppGatewayHealthy = 0

  // Single chunked rowid scan across listed rows instead of ~14 separate whole-table scans.
  const providerSets = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const allProviderSets = { total: new Set(), L402: new Set(), x402: new Set(), MPP: new Set() }
  const bounds = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  const chunk = database.prepare(
    `SELECT url, protocol, is_template, is_demo, x402_payment_valid, health_status, hostname
     FROM services NOT INDEXED
     WHERE rowid > ? AND rowid <= ? AND ${LISTED}`
  )
  for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += chunkRows) {
    for (const svc of chunk.all(from, from + chunkRows)) {
      totalIndexed++
      healthMap[svc.health_status] = (healthMap[svc.health_status] || 0) + 1

      const isVerified =
        (svc.protocol === 'x402' && svc.x402_payment_valid === 1) ||
        (svc.protocol === 'L402' && svc.health_status === 'healthy') ||
        (svc.protocol === 'MPP' && svc.health_status === 'healthy')
      if (isVerified) verifiedCount++

      if (svc.protocol === 'L402') {
        l402Total++
        if (svc.health_status === 'healthy') l402Healthy++
      } else if (svc.protocol === 'x402') {
        x402Total++
        if (svc.x402_payment_valid === 1) x402Verified++
        if (svc.health_status === 'healthy') x402Healthy++
      } else if (svc.protocol === 'MPP') {
        mppTotal++
        if (svc.health_status === 'healthy') mppHealthy++
        const lowerHost = typeof svc.hostname === 'string' ? svc.hostname.toLowerCase() : ''
        if (lowerHost.endsWith('.mpp.tempo.xyz') || lowerHost.endsWith('.mpp.paywithlocus.com')) {
          mppGatewayTotal++
          if (svc.health_status === 'healthy') mppGatewayHealthy++
        }
      }

      if (!svc.is_template && !svc.is_demo) {
        let host
        try { host = new URL(svc.url).hostname } catch { continue }
        allProviderSets.total.add(host)
        allProviderSets[svc.protocol]?.add(host)
        if (isVerified) {
          providerSets.total.add(host)
          providerSets[svc.protocol]?.add(host)
        }
      }
    }
    yield
  }

  const mppVerified = mppHealthy
  const lastHealthCheck = database.prepare('SELECT MAX(checked_at) as t FROM health_checks').get()?.t || null
  yield

  const stats = {
    totalIndexed,
    verified: verifiedCount,
    distinctProviders: allProviderSets.total.size,
    verifiedProviders: providerSets.total.size,
    ...healthMap,
    lastHealthCheck,
    l402: { endpoints: l402Total, verified: l402Healthy, healthy: l402Healthy, providers: providerSets.L402.size, allProviders: allProviderSets.L402.size },
    x402: { endpoints: x402Total, verified: x402Verified, healthy: x402Healthy, providers: providerSets.x402.size, allProviders: allProviderSets.x402.size },
    mpp: { endpoints: mppTotal, verified: mppVerified, healthy: mppHealthy, providers: providerSets.MPP.size, allProviders: allProviderSets.MPP.size, gatewayEndpoints: mppGatewayTotal, gatewayVerified: mppGatewayHealthy },
  }

  // Probe sample for flow visualization
  const probeSample = buildProbeSample(database, 'L402')

  return { stats, probeSample }
}

export const homepageCache = createStatsCache({
  name: 'homepage',
  compute: (database) => computeHomepageStats(database),
  ttlMs: HOMEPAGE_STATS_TTL_MS,
  initialDelayMs: 5_000,
})

// /stats & /stats-dev: latency histogram + category gap map + reliability scoreboard.
export const statsPageCache = createStatsCache({
  name: 'stats-page',
  compute: function* (database = db) {
    const latency = getLatencyData(database)
    yield
    const categoryGap = getCategoryGapData(database)
    yield
    const scoreboard = getScoreboardData(database)
    return { latency, categoryGap, scoreboard }
  },
  ttlMs: HOMEPAGE_STATS_TTL_MS,
})

// /sitemap.xml & /sitemap-services-:page.xml: background-cached, sharded service URLs.
export const SITEMAP_SHARD_SIZE = 5000

function hasSourceToken(source, token) {
  if (typeof source !== 'string' || !source) return false
  return source.split(',').some(part => part.trim() === token)
}

function sitemapBucketIndex(row) {
  const tierRank = row.supply_tier === 'tier1_curated'
    ? 0
    : (row.featured === 1 || hasSourceToken(row.source, 'exclusive') ? 1 : 2)
  const verifiedRank = row.domain_verified === 1 ? 0 : 1
  return tierRank * 2 + verifiedRank
}

function compareSitemapEntryId(a, b) {
  if (a.id < b.id) return -1
  if (a.id > b.id) return 1
  return 0
}

/**
 * Scan all listed non-template/non-demo services in bounded rowid chunks, bucketed by
 * explicit priority (tier1_curated -> featured/exclusive -> other, domain_verified DESC, id ASC).
 */
export function* computeSitemapEntries(database = db, { chunkRows = SCAN_CHUNK_ROWS } = {}) {
  if (database.open === false) return { entries: [], totalPages: 0 }
  const buckets = [[], [], [], [], [], []]
  const bounds = database.prepare('SELECT MIN(rowid) AS lo, MAX(rowid) AS hi FROM services').get()
  const chunk = database.prepare(
    `SELECT id, updated_at, supply_tier, featured, source, domain_verified
     FROM services NOT INDEXED
     WHERE rowid > ? AND rowid <= ? AND ${LISTED} AND is_template = 0 AND is_demo = 0`
  )
  for (let from = (bounds?.lo ?? 1) - 1; bounds?.hi != null && from < bounds.hi; from += chunkRows) {
    if (database.open === false) return { entries: [], totalPages: 0 }
    for (const row of chunk.all(from, from + chunkRows)) {
      const lastmod = row.updated_at ? String(row.updated_at).split(/[ T]/)[0] : null
      buckets[sitemapBucketIndex(row)].push({ id: row.id, lastmod })
    }
    yield
  }

  const entries = []
  for (const bucket of buckets) {
    bucket.sort(compareSitemapEntryId)
    for (const item of bucket) entries.push(item)
    yield
  }

  return {
    entries,
    totalPages: Math.ceil(entries.length / SITEMAP_SHARD_SIZE),
  }
}

export const sitemapCache = createStatsCache({
  name: 'sitemap',
  compute: (database) => computeSitemapEntries(database),
  ttlMs: HOMEPAGE_STATS_TTL_MS,
})

// /opportunities and /api/v1/opportunities. Cached for all, L402, x402, and MPP.
export const opportunitiesKey = (protocol) => normalizeOpportunityProtocol(protocol) ?? 'all'
export const opportunitiesCache = createStatsCache({
  name: 'opportunities',
  compute: function* (database = db) {
    const all = findOpportunities(database, {})
    yield
    const L402 = findOpportunities(database, { protocol: 'L402' })
    yield
    const x402 = findOpportunities(database, { protocol: 'x402' })
    yield
    const MPP = findOpportunities(database, { protocol: 'MPP' })
    return { all, L402, x402, MPP }
  },
  ttlMs: HOMEPAGE_STATS_TTL_MS,
})

/** Cached opportunities for a protocol filter, or null before the first refresh. */
export function getCachedOpportunities(protocol) {
  const normalized = normalizeOpportunityProtocol(protocol)
  if (opportunitiesCache.ttlMs === 0) return findOpportunities(db, { protocol: normalized })
  return opportunitiesCache.get()?.value?.[opportunitiesKey(normalized)] ?? null
}

/**
 * Shown by cached pages until their first background refresh lands. 200, not 503: a 503
 * document is a browser console error for every visitor in the first seconds after boot
 * (and failed the e2e handler smoke tests). no-store keeps caches from holding it.
 */
function statsLoadingPage(res, title) {
  res.set('Retry-After', '30')
  res.set('Cache-Control', 'no-store')
  res.send(layout(title, '<div class="container"><h1>' + title + '</h1><p>Stats are loading. Refresh in a minute.</p></div>'))
}

router.get('/', (req, res) => {
  const cached = homepageCache.get()
  const stats = cached?.value?.stats ?? null
  // Before the first background refresh: render with placeholders, and keep caches from holding it.
  if (!stats) res.set('Cache-Control', 'no-store')

  // Featured endpoints for Agent Discovery default view
  const FEATURED_IDS = [
    // L402 — 3 endpoints (Mutinynet first to showcase Lightning)
    'c2323cdb-8d35-44e1-a093-209beec8afa9', // Mutinynet Faucet (healthy, reliability 95)
    'a63c1e77-cab0-4740-8d82-5a6fe451794f', // L402 Apps: Get APIs Directory (healthy, reliability 95)
    '831e8bac-0197-426c-b826-500384f23673', // Sats4AI: File Conversion (healthy, reliability 95)
    // x402 — 4 endpoints
    '6a46b58c-8829-4e1b-adaa-fd4333f48bcf', // AgentMail: Create a draft email (healthy, reliability 95)
    '71972e33-e5c0-47df-81c9-5c74bd600554', // Nansen: Find related wallets (healthy, reliability 100)
    '9387a1ec-e775-491a-8c8a-159b76979625', // Nansen: Who bought/sold token (healthy, reliability 100)
    'c467f0c6-db53-4f61-be26-999012092691', // Firecrawl web scraper (healthy, reliability 95)
    // MPP — 3 endpoints
    'bdbf6a07-9108-4fe4-b35b-eea76b824d3e', // Anthropic: Create messages with Claude (degraded, brand recognition)
    '8464d51f-706f-4fd8-b377-acbe5075624f', // AgentMail: Create inbox (healthy, reliability 87)
    '040a83af-438a-4683-ae85-d9154edfdf33', // AgentMail: Create pod (healthy, reliability 87)
  ]
  const placeholders = FEATURED_IDS.map(() => '?').join(',')
  const featuredServices = db.prepare(
    `SELECT ${API_COLUMNS} FROM services WHERE id IN (${placeholders}) AND (status = 'active' OR status IS NULL) AND ${NOT_QUARANTINED} AND health_status != 'down'`
  ).all(...FEATURED_IDS)
  attachRelatedProtocols(db, featuredServices)

  // Preserve FEATURED_IDS order (SQL WHERE IN doesn't guarantee order)
  const idOrder = new Map(FEATURED_IDS.map((id, i) => [id, i]))
  featuredServices.sort((a, b) => (idOrder.get(a.id) ?? 999) - (idOrder.get(b.id) ?? 999))

  // Probe sample for flow visualization (computed with the stats; static example until then)
  const probeSample = cached?.value?.probeSample ?? buildStaticProbeSample('L402')

  res.send(demoPage({ stats, probeSample, featuredServices, meta: {
    canonical: '/',
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'WebApplication',
      name: '402 Index',
      url: 'https://402index.io',
      description: 'Protocol-agnostic directory of paid APIs (L402, x402, MPP) for AI agents. Indexed, verified, and searchable.',
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Web',
      offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
    },
  } }))
})

// Stats page (simplified — latency table + gap map only)
router.get('/stats', (req, res) => {
  const cached = statsPageCache.get()?.value
  if (!cached) return statsLoadingPage(res, 'Stats')
  res.send(statsSimplePage({ latency: cached.latency, categoryGap: cached.categoryGap }))
})

// Stats dev page (full scoreboard + latency + gap map — hidden, not in nav)
router.get('/stats-dev', (req, res) => {
  const cached = statsPageCache.get()?.value
  if (!cached) return statsLoadingPage(res, 'Stats')
  res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=600')
  res.send(statsPage({ scoreboard: cached.scoreboard, latency: cached.latency, categoryGap: cached.categoryGap }))
})

// Directory page (formerly /)
router.get('/directory', (req, res) => {
  const startTime = Date.now()
  const { protocol, category, health, source, q, featured, sort, payment_valid, limit: rawLimit, offset: rawOffset } = req.query
  const filters = { protocol, category, health, source, q, featured: featured === 'true', sort, payment_valid: payment_valid === 'true' }

  const maxOffset = resolveMaxServicesOffset()
  const parsedLimit = parseInt(scalarParam(rawLimit), 10)
  const clampedLimit = Math.min(Math.max(Number.isNaN(parsedLimit) ? 50 : parsedLimit, 1), 200)
  const parsedOffset = parseInt(scalarParam(rawOffset), 10)
  const clampedOffset = Math.min(Math.max(Number.isNaN(parsedOffset) ? 0 : parsedOffset, 0), maxOffset)

  const { services, total, limit, offset } = queryServices(db, {
    protocol, category, health, source, q, featured, sort, payment_valid, order: req.query.order, rawLimit: clampedLimit, rawOffset: clampedOffset,
  }, PAGE_COLUMNS)

  const stats = { verified: 0, totalIndexed: 0, healthy: 0, degraded: 0, down: 0, unknown: 0 }

  // Categories for dropdown — read from background categoriesCache (zero per-request GROUP BY)
  const catEntry = categoriesCache.get()
  const categories = catEntry ? flattenCategoryTree(catEntry.value) : []
  res.set('Cache-Control', catEntry ? 'public, max-age=60, stale-while-revalidate=300' : 'no-store')

  const btcUsdRate = getCachedBtcUsdRate()
  res.send(homePage({ services, total, limit, offset, maxOffset, filters, stats, categories, btcUsdRate }))

  logQuery({
    queryText: q || null,
    filters: JSON.stringify({ protocol, category, health, source, featured, sort, payment_valid }),
    resultCount: total,
    responseTimeMs: Date.now() - startTime,
    userAgent: req.get('User-Agent') || null,
  })
})

// Service detail
router.get('/service/:id', (req, res) => {
  const service = db.prepare('SELECT * FROM services WHERE id = ? AND (provider_deleted = 0 OR provider_deleted IS NULL)').get(req.params.id)
  if (!service) {
    res.set('Cache-Control', 'no-store')
    return res.status(404).send(layout('Not Found', '<div class="container"><h1>Service not found</h1><p><a href="/">Back to directory</a></p></div>'))
  }

  const health_checks = db.prepare(
    'SELECT id, checked_at, status, response_time_ms, http_status, error_message FROM health_checks WHERE service_id = ? ORDER BY checked_at DESC LIMIT 20'
  ).all(req.params.id)

  const related_services = db.prepare(
    `SELECT id, protocol, health_status, price_sats, price_usd, payment_asset, payment_network, reliability_score, uptime_30d, latency_p50_ms
     FROM services
     WHERE url = ? AND id != ? AND (status = 'active' OR status IS NULL) AND (provider_deleted = 0 OR provider_deleted IS NULL)`
  ).all(service.url, service.id)

  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300')
  res.send(detailPage({ ...service, health_checks, related_services, quarantine: isHostQuarantined(db, service.hostname) }))
})

// About
router.get('/about', (req, res) => {
  res.send(aboutPage())
})

// API docs
router.get('/api-docs', (req, res) => {
  res.send(apiDocsPage())
})

// Domain verification guide
router.get('/verify', (req, res) => {
  res.send(verifyPage())
})

// Card registration confirmation (Stripe Checkout success_url from router/src/registration.ts)
router.get('/registered', (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.status(200).send(
    layout(
      'Card Registered',
      `<div class="container" style="max-width:640px;padding:48px 20px;">
        <h1 style="font-size:26px;color:var(--text-bright);margin-bottom:12px;">Card registered</h1>
        <p style="margin-bottom:16px;">Your payment method has been saved. You can return to your agent or MCP client and retry your request.</p>
        <p style="margin-bottom:24px;">Want to manage API keys, review delivery receipts, or check your developer account?</p>
        <p><a href="/console" class="filter-btn" style="display:inline-block;text-decoration:none;">Open Developer Console</a></p>
      </div>`
    )
  )
})

// Demo redirect (301 to homepage)
router.get('/demo', (req, res) => {
  res.redirect(301, '/')
})

// Admin dashboard — auth is client-side via API calls.
// The /api/v1/admin/* endpoints are server-side gated at src/server.js:97.
// Do NOT add Bearer-token middleware here — browsers do not send Bearer
// tokens on plain GET, and this route would be unreachable from a browser.
// See #184 / PR #28 for historical context; defense-in-depth for
// this HTML page (if ever desired) must use cookie-session or HTTP Basic
// Auth, not Bearer.
router.get('/admin', (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.send(adminPage())
})

// Opportunities page
router.get('/opportunities', (req, res) => {
  const protocol = normalizeOpportunityProtocol(req.query.protocol)
  const opportunities = getCachedOpportunities(protocol)
  if (!opportunities) return statsLoadingPage(res, 'Opportunities')
  res.send(opportunitiesPage({ opportunities, protocol }))
})

// ─── Probe Sample Builder ─────────────────────────────────────────────────────

export function buildProbeSample(database, protocol = 'L402') {
  const proto = protocol === 'x402' ? 'x402' : protocol === 'MPP' ? 'MPP' : 'L402'

  // Find a healthy service with recent health check data
  const service = database.prepare(`
    SELECT id, name, url, protocol, price_sats, price_usd, category, provider, payment_asset, payment_network
    FROM services
    WHERE (status = 'active' OR status IS NULL) AND ${NOT_QUARANTINED}
      AND protocol = ?
      AND health_status = 'healthy'
      AND reliability_score IS NOT NULL
    ORDER BY reliability_score DESC
    LIMIT 1
  `).get(proto)

  if (!service) {
    return buildStaticProbeSample(proto)
  }

  const healthCheck = database.prepare(`
    SELECT checked_at, status, response_time_ms, http_status
    FROM health_checks
    WHERE service_id = ?
    ORDER BY checked_at DESC
    LIMIT 1
  `).get(service.id)

  const flow = proto === 'MPP' ? {
    request: `GET ${service.url}`,
    responseStatus: 402,
    protocolHeaders: {
      MPP: `WWW-Authenticate: Payment id="<session-id>", realm="${service.provider || 'provider'}", method="tempo", intent="session", request="<base64-payment-details>"`,
    },
    retryHeader: 'Authorization: Payment <session-token>',
    successStatus: 200,
  } : proto === 'L402' ? {
    request: `GET ${service.url}`,
    responseStatus: 402,
    protocolHeaders: {
      L402: `WWW-Authenticate: L402 macaroon="AGIAJEem...", invoice="lnbc${service.price_sats || 100}n1..."`,
    },
    retryHeader: 'Authorization: L402 <macaroon>:<preimage>',
    successStatus: 200,
  } : {
    request: `GET ${service.url}`,
    responseStatus: 402,
    protocolHeaders: {
      x402: `PAYMENT-REQUIRED: { "accepts": [{ "asset": "${service.payment_asset || 'USDC'}", "amount": "${service.price_usd ? Math.round(service.price_usd * 1000000) : '10000'}", "facilitator": "https://x402.org/facilitator" }] }`,
    },
    retryHeader: 'X-PAYMENT: <base64-encoded-signed-payment>',
    successStatus: 200,
  }

  return {
    service: {
      name: service.name,
      url: service.url,
      protocol: service.protocol,
      price_sats: service.price_sats,
      price_usd: service.price_usd,
      category: service.category,
      provider: service.provider,
    },
    healthCheck: healthCheck || {
      checked_at: null,
      status: 'unknown',
      response_time_ms: null,
      http_status: null,
    },
    flow,
  }
}

function buildStaticProbeSample(protocol) {
  if (protocol === 'MPP') {
    return {
      service: {
        name: 'Example MPP API',
        url: 'https://api.example.com/resource',
        protocol: 'MPP',
        price_sats: null,
        price_usd: 0.002,
        category: 'ai',
        provider: 'Example',
      },
      healthCheck: { checked_at: null, status: 'unknown', response_time_ms: null, http_status: null },
      flow: {
        request: 'GET https://api.example.com/resource',
        responseStatus: 402,
        protocolHeaders: {
          MPP: 'WWW-Authenticate: Payment id="sess_abc123", realm="example", method="tempo", intent="session", request="eyJhbW91bnQiOiIxMDAwMCJ9"',
        },
        retryHeader: 'Authorization: Payment <session-token>',
        successStatus: 200,
      },
    }
  }
  if (protocol === 'x402') {
    return {
      service: {
        name: 'Example x402 API',
        url: 'https://api.example.com/data',
        protocol: 'x402',
        price_sats: null,
        price_usd: 0.01,
        category: 'data',
        provider: 'Example',
      },
      healthCheck: { checked_at: null, status: 'unknown', response_time_ms: null, http_status: null },
      flow: {
        request: 'GET https://api.example.com/data',
        responseStatus: 402,
        protocolHeaders: {
          x402: 'PAYMENT-REQUIRED: { "accepts": [{ "asset": "USDC", "amount": "10000", "facilitator": "https://x402.org/facilitator" }] }',
        },
        retryHeader: 'X-PAYMENT: <base64-encoded-signed-payment>',
        successStatus: 200,
      },
    }
  }
  return {
    service: {
      name: 'Example L402 API',
      url: 'https://api.example.com/weather',
      protocol: 'L402',
      price_sats: 10,
      price_usd: null,
      category: 'data/weather',
      provider: 'Example',
    },
    healthCheck: { checked_at: null, status: 'unknown', response_time_ms: null, http_status: null },
    flow: {
      request: 'GET https://api.example.com/weather',
      responseStatus: 402,
      protocolHeaders: {
        L402: 'WWW-Authenticate: L402 macaroon="AGIAJEem...", invoice="lnbc100n1..."',
      },
      retryHeader: 'Authorization: L402 <macaroon>:<preimage>',
      successStatus: 200,
    },
  }
}

export default router
