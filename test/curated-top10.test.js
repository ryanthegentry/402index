import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { mkdtempSync, rmSync, writeFileSync, unlinkSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

import db, {
  ensureCuratedColumnsSchema,
  ensureGraphTablesSchema,
  ensureEndpointVerificationsSchema,
  ensureAggregatorHealthSchema,
  ensureJanitorSchema,
  ensureRouterOutcomesSchema,
} from '../src/db.js'
import { ensureQuarantineSchema } from '../src/services/visibility.js'
import { ensureSchedulerEvents } from '../src/services/scheduler-events.js'
import { createTestDb } from './helpers/test-db.js'
import { CANONICAL_CAPABILITIES } from '../src/ops/decide.js'
import { classifyServices, flagTemplates, flagDemos, computeClassification } from '../src/services/classify.js'
import { computeHostFanout, computeAuthorityScores } from '../src/graph/rank.js'
import { syncGraphOnce, resetGraphSyncShutdown } from '../src/graph/sync.js'
import { LADYBUG_AVAILABLE, createGraphStore } from '../src/graph/ladybug.js'
import { discoverServicesV2, getCapabilityRoutes } from '../src/queries/graph-search.js'
import { runJanitorTick, approveProposal, resetJanitorShutdown } from '../src/ops/janitor.js'
import { pollMPP } from '../src/aggregators/mpp.js'
import { pollMppscan } from '../src/aggregators/mppscan.js'
import { pollBazaar } from '../src/aggregators/bazaar.js'
import { pollSponge } from '../src/aggregators/sponge.js'
import { pollL402Directory } from '../src/aggregators/l402directory.js'
import { pollL402Apps } from '../src/aggregators/l402apps.js'
import { pollSatring } from '../src/aggregators/satring.js'
import { resolveProbeUrl } from '../src/health/checker.js'
import { getAggregatorsHealth, recordAggregatorFailure, shouldSkipAggregator } from '../src/aggregators/watchdog.js'
import { getVerification } from '../src/services/claim-check.js'
import { loadCuratedListings } from '../src/listings.js'
import { shutdown, resetShutdownState, runExclusive } from '../src/scheduler.js'
import {
  CURATED_MANIFESTS_DIR,
  CURATED_CLAIM_CHECK_JOB_NAME,
  CURATED_WATCHDOG_SOURCE,
  loadCuratedManifests,
  syncCuratedManifests,
  syncCuratedTop10,
  readCuratedClaimCheckConfig,
  runCuratedClaimCheckTick,
  startCuratedClaimCheckScheduler,
  stopCuratedClaimCheckScheduler,
  requestCuratedClaimCheckShutdown,
  resetCuratedClaimCheckShutdown,
} from '../src/aggregators/curated-top10.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const CANONICAL_SET = new Set(CANONICAL_CAPABILITIES)

const tempDirs = []
function makeTempDir(prefix = '402index-curated-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createRichTestDb() {
  const testDb = createTestDb()
  ensureCuratedColumnsSchema(testDb)
  ensureGraphTablesSchema(testDb)
  ensureEndpointVerificationsSchema(testDb)
  ensureAggregatorHealthSchema(testDb)
  ensureRouterOutcomesSchema(testDb)
  ensureSchedulerEvents(testDb)
  ensureJanitorSchema(testDb)
  ensureQuarantineSchema(testDb)
  return testDb
}

function assertLadybugOrSkip(t) {
  if (!LADYBUG_AVAILABLE) {
    if (process.env.CI === 'true') {
      assert.fail('LADYBUG_AVAILABLE must be true when CI=true')
    }
    t.skip('@ladybugdb/core native addon not available in this local environment')
    return false
  }
  return true
}

function makeMppChallengeHeader(realm = 'api.example.com', amount = '10000') {
  const reqObj = {
    amount,
    currency: '0x20c0000000000000000000000000000000000001',
    recipient: '0x1111111111111111111111111111111111111111',
  }
  const reqB64 = Buffer.from(JSON.stringify(reqObj)).toString('base64url')
  return `Payment id="ch-1", realm="${realm}", method="tempo", intent="charge", request="${reqB64}"`
}

function makeX402ChallengeHeader(amountMicroUsdc = '20000') {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:8453',
        amount: amountMicroUsdc,
        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        payTo: '0x2222222222222222222222222222222222222222',
        maxTimeoutSeconds: 60,
      },
    ],
  }
  return Buffer.from(JSON.stringify(payload)).toString('base64')
}

afterEach(() => {
  stopCuratedClaimCheckScheduler()
  resetCuratedClaimCheckShutdown()
  resetGraphSyncShutdown()
  resetJanitorShutdown()
  resetShutdownState()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Curated Group A YAML manifests validation', () => {
  it('loads and validates all 10 production Group A manifests under JSON_SCHEMA against CANONICAL_CAPABILITIES', () => {
    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    assert.equal(manifests.length, 10)

    const slugs = new Set(manifests.map(m => m.slug))
    const expectedSlugs = [
      'exa',
      'firecrawl',
      'apify',
      'browserbase',
      'brave-search',
      'financial-datasets',
      'parallel',
      'agentmail',
      'dune',
      'telnyx',
    ]
    for (const s of expectedSlugs) {
      assert.ok(slugs.has(s), `Missing Group A manifest: ${s}`)
    }

    for (const m of manifests) {
      assert.equal(m.supply_tier, 'tier1_curated')
      assert.ok(['open_mpp', 'open_x402', 'open_l402', 'commercial_self_serve'].includes(m.resale_tier))
      assert.ok(['L402', 'x402', 'both', 'MPP'].includes(m.protocol))
      assert.ok(['GET', 'POST', 'PUT', 'DELETE'].includes(m.http_method))
      assert.ok(['probeable', 'unprobeable'].includes(m.probe_status))
      assert.ok(m.url.startsWith('https://'), `Expected https URL for ${m.slug}: ${m.url}`)
      assert.equal(new URL(m.url).search, '', `Canonical URL for ${m.slug} must not embed probe query params`)
      assert.ok(m.capabilities.length >= 1, `Expected capabilities for ${m.slug}`)
      for (const cap of m.capabilities) {
        assert.ok(CANONICAL_SET.has(cap), `Non-canonical capability ${cap} in ${m.slug}`)
        assert.notEqual(cap, 'web-scrape')
        assert.notEqual(cap, 'comms-telephony')
      }
      for (const fb of m.fallback_for) {
        assert.ok(slugs.has(fb.target), `Dangling fallback_for target ${fb.target} in ${m.slug}`)
        assert.notEqual(fb.target, m.slug)
        assert.ok(CANONICAL_SET.has(fb.capability))
        assert.ok(Number.isInteger(fb.priority) && fb.priority >= 1 && fb.priority <= 1000)
      }
    }

    // Verify specific audited endpoints and symmetric chains
    const bySlug = new Map(manifests.map(m => [m.slug, m]))
    assert.equal(bySlug.get('exa').url, 'https://api.exa.ai/search')
    assert.equal(bySlug.get('parallel').url, 'https://parallelmpp.dev/v1beta/search')
    assert.equal(bySlug.get('brave-search').url, 'https://search.agent.s.brave.app/res/v1/web/search')
    assert.equal(
      resolveProbeUrl(bySlug.get('brave-search').url, bySlug.get('brave-search').input_schema),
      'https://search.agent.s.brave.app/res/v1/web/search?q=bitcoin'
    )
    assert.equal(bySlug.get('firecrawl').url, 'https://firecrawl.mpp.tempo.xyz/v1/scrape')
    assert.equal(bySlug.get('apify').url, 'https://agi.apify.com/v2/acts')
    assert.equal(bySlug.get('browserbase').url, 'https://mpp.browserbase.com/v1/sessions')
    assert.equal(bySlug.get('financial-datasets').url, 'https://api.financialdatasets.ai/financials/income-statements')
    assert.equal(
      resolveProbeUrl(bySlug.get('financial-datasets').url, bySlug.get('financial-datasets').input_schema),
      'https://api.financialdatasets.ai/financials/income-statements?ticker=AAPL'
    )
    assert.equal(bySlug.get('financial-datasets').price_usd, 0.02)
    assert.equal(bySlug.get('financial-datasets').resale_tier, 'commercial_self_serve')
    assert.equal(bySlug.get('agentmail').url, 'https://mpp.api.agentmail.to/v0/inboxes')
    assert.equal(bySlug.get('dune').url, 'https://api.dune.com/api/v1/sql/execute')
    assert.equal(bySlug.get('telnyx').url, 'https://x402.telnyx.com/v2/ai/audio/speech')
    assert.deepEqual(bySlug.get('telnyx').capabilities, ['voice-speech'])
    assert.deepEqual(bySlug.get('firecrawl').capabilities, ['web-scraping'])
    assert.deepEqual(bySlug.get('apify').capabilities, ['web-scraping'])
  })

  it('rejects unsafe YAML tags, bad URLs/private IPs, non-canonical slugs, invalid tiers, self-edges, dangling targets, and duplicates', () => {
    const baseValid = [
      'slug: alpha',
      'name: Alpha API',
      'provider: Alpha',
      'url: https://alpha.example.com/v1/search',
      'protocol: MPP',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_mpp',
      'probe_status: probeable',
      'capabilities:',
      '  - web-search',
    ].join('\n')

    const badCases = [
      ['unsafe YAML tag', `${baseValid}\ndescription: !!js/function "function(){ return 1 }"`],
      ['non-object YAML', '- just\n- a\n- list'],
      ['non-http scheme', baseValid.replace('https://alpha.example.com/v1/search', 'file:///etc/passwd')],
      ['userinfo in URL', baseValid.replace('https://alpha.example.com/v1/search', 'https://user:pass@alpha.example.com/v1/search')],
      ['private IPv4', baseValid.replace('https://alpha.example.com/v1/search', 'http://127.0.0.1/v1/search')],
      ['private IPv6', baseValid.replace('https://alpha.example.com/v1/search', 'http://[::1]/v1/search')],
      ['IPv4-mapped IPv6 loopback', baseValid.replace('https://alpha.example.com/v1/search', 'http://[::ffff:7f00:1]/v1/search')],
      ['localhost hostname', baseValid.replace('https://alpha.example.com/v1/search', 'http://localhost/v1/search')],
      ['invalid protocol', baseValid.replace('protocol: MPP', 'protocol: grpc')],
      ['invalid http_method', baseValid.replace('http_method: POST', 'http_method: PATCH')],
      ['wrong supply_tier', baseValid.replace('supply_tier: tier1_curated', 'supply_tier: standard')],
      ['invalid resale_tier', baseValid.replace('resale_tier: open_mpp', 'resale_tier: partner_custom')],
      ['invalid probe_status', baseValid.replace('probe_status: probeable', 'probe_status: maybe')],
      ['non-canonical capability web-scrape', baseValid.replace('- web-search', '- web-scrape')],
      ['non-canonical capability comms-telephony', baseValid.replace('- web-search', '- comms-telephony')],
      ['invalid input_schema', `${baseValid}\ninput_schema: "not-an-object"`],
      ['invalid input_schema type', `${baseValid}\ninput_schema:\n  type: bogus`],
      ['self-edge fallback_for', `${baseValid}\nfallback_for:\n  - target: alpha\n    capability: web-search\n    priority: 10`],
      ['dangling target fallback_for', `${baseValid}\nfallback_for:\n  - target: does-not-exist\n    capability: web-search\n    priority: 10`],
      ['out-of-range priority', `${baseValid}\nfallback_for:\n  - target: beta\n    capability: web-search\n    priority: 0`],
    ]

    for (const [label, content] of badCases) {
      const dir = makeTempDir('402index-bad-yaml-')
      writeFileSync(join(dir, 'alpha.yaml'), content, 'utf8')
      assert.throws(
        () => loadCuratedManifests(dir),
        `Expected loadCuratedManifests to reject: ${label}`
      )
    }

    // Duplicate (normalizedUrl, protocol) across two manifests
    const dupDir = makeTempDir('402index-dup-yaml-')
    writeFileSync(join(dupDir, 'alpha.yaml'), baseValid, 'utf8')
    writeFileSync(
      join(dupDir, 'beta.yaml'),
      baseValid
        .replace('slug: alpha', 'slug: beta')
        .replace('https://alpha.example.com/v1/search', 'https://ALPHA.EXAMPLE.COM/v1/search/'),
      'utf8'
    )
    assert.throws(
      () => loadCuratedManifests(dupDir),
      /duplicate/i,
      'Expected duplicate (normalizedUrl, protocol) to be rejected'
    )
  })
})

describe('Curated sync, protection, and reconciliation on :memory: SQLite', () => {
  it('idempotently upserts services, capabilities, and fallback_edges without adding triggers or calling OpenAI', () => {
    const testDb = createRichTestDb()
    const origFetch = globalThis.fetch
    let fetchCalled = false
    globalThis.fetch = async () => {
      fetchCalled = true
      throw new Error('Unexpected live fetch during syncCuratedManifests')
    }

    try {
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      assert.equal(r1.synced, 10)
      assert.equal(r1.created, 10)
      assert.equal(r1.updated, 0)
      assert.equal(r1.skippedTombstones, 0)

      // Second sync is fully idempotent
      const r2 = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      assert.equal(r2.synced, 10)
      assert.equal(r2.created, 0)
      assert.equal(r2.updated, 10)
      assert.equal(r2.capabilitiesPruned, 0)
      assert.equal(r2.fallbacksPruned, 0)

      const serviceCount = testDb.prepare("SELECT COUNT(*) AS c FROM services WHERE supply_tier = 'tier1_curated'").get().c
      assert.equal(serviceCount, 10)

      const capCount = testDb.prepare("SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE source = 'curated'").get().c
      assert.equal(capCount, 10)

      // 6 web-search edges + 2 web-scraping edges = 8 symmetric curated fallback edges
      const fbCount = testDb.prepare("SELECT COUNT(*) AS c FROM fallback_edges WHERE source = 'curated'").get().c
      assert.equal(fbCount, 8)

      // Verify zero SQLite triggers were added
      const triggerCount = testDb.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c
      assert.equal(triggerCount, 0)

      // Verify fallback_edges direction: Exa primary (from_service_id) -> Parallel (prio 10) and Brave (prio 20)
      const exaId = r2.servicesBySlug.exa
      const parallelId = r2.servicesBySlug.parallel
      const braveId = r2.servicesBySlug['brave-search']
      const exaFallbacks = testDb.prepare(`
        SELECT to_service_id, capability_slug, priority, source
        FROM fallback_edges
        WHERE from_service_id = ?
        ORDER BY priority ASC
      `).all(exaId)
      assert.deepEqual(exaFallbacks, [
        { to_service_id: parallelId, capability_slug: 'web-search', priority: 10, source: 'curated' },
        { to_service_id: braveId, capability_slug: 'web-search', priority: 20, source: 'curated' },
      ])

      assert.equal(fetchCalled, false)
    } finally {
      globalThis.fetch = origFetch
      testDb.close()
    }
  })

  it('honors provider_deleted tombstones, preserves domain_verified=1 fields + provider, and prunes stale curated tags/edges without touching janitor rows', () => {
    const testDb = createRichTestDb()
    const tempManifests = makeTempDir('402index-curated-copy-')
    cpSync(CURATED_MANIFESTS_DIR, tempManifests, { recursive: true })

    try {
      // Initial sync
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: tempManifests })
      const exaId = r1.servicesBySlug.exa
      const parallelId = r1.servicesBySlug.parallel
      const braveId = r1.servicesBySlug['brave-search']
      const duneId = r1.servicesBySlug.dune

      // Seed non-curated janitor rows that MUST survive reconciliation
      testDb.prepare(`
        INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
        VALUES (?, 'data-api', 0.9, 'janitor')
      `).run(duneId)
      testDb.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
        VALUES (?, ?, 'data-api', 50, 'janitor')
      `).run(duneId, exaId)

      // 1. Mark Exa as domain_verified = 1 with custom provider edits across all 8 editable fields + provider
      testDb.prepare(`
        UPDATE services SET
          domain_verified = 1,
          name = 'Exa Verified Custom Name',
          description = 'Custom verified description',
          category = 'custom-cat',
          price_usd = 0.05,
          price_sats = 42,
          payment_asset = 'CUSTOM_ASSET',
          payment_network = 'CustomNet',
          http_method = 'PUT',
          provider = 'Exa Verified Corp',
          source = 'mpp'
        WHERE id = ?
      `).run(exaId)

      // 2. Tombstone Parallel (provider_deleted = 1)
      testDb.prepare('UPDATE services SET provider_deleted = 1 WHERE id = ?').run(parallelId)

      // 3. Remove dune.yaml from tempManifests to test stale manifest cleanup
      unlinkSync(join(tempManifests, 'dune.yaml'))

      // Re-sync
      const r2 = syncCuratedManifests({ database: testDb, manifestsDir: tempManifests })
      assert.equal(r2.skippedTombstones, 1)
      assert.equal(r2.synced, 8) // 10 - 1 removed (dune) - 1 tombstoned (parallel)

      // Verify all 8 editable fields + provider were preserved on domain_verified = 1 Exa
      const exaRow = testDb.prepare('SELECT * FROM services WHERE id = ?').get(exaId)
      assert.equal(exaRow.name, 'Exa Verified Custom Name')
      assert.equal(exaRow.description, 'Custom verified description')
      assert.equal(exaRow.category, 'custom-cat')
      assert.equal(exaRow.price_usd, 0.05)
      assert.equal(exaRow.price_sats, 42)
      assert.equal(exaRow.payment_asset, 'CUSTOM_ASSET')
      assert.equal(exaRow.payment_network, 'CustomNet')
      assert.equal(exaRow.http_method, 'PUT')
      assert.equal(exaRow.provider, 'Exa Verified Corp')
      assert.equal(exaRow.supply_tier, 'tier1_curated')
      assert.equal(exaRow.source, 'mpp,curated')

      // Verify tombstoned Parallel remained deleted and has zero curated capabilities or inbound/outbound curated edges
      const parallelRow = testDb.prepare('SELECT provider_deleted FROM services WHERE id = ?').get(parallelId)
      assert.equal(parallelRow.provider_deleted, 1)
      const parallelCuratedCaps = testDb.prepare(
        "SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = ? AND source = 'curated'"
      ).get(parallelId).c
      assert.equal(parallelCuratedCaps, 0)
      const parallelCuratedEdges = testDb.prepare(
        "SELECT COUNT(*) AS c FROM fallback_edges WHERE (from_service_id = ? OR to_service_id = ?) AND source = 'curated'"
      ).get(parallelId, parallelId).c
      assert.equal(parallelCuratedEdges, 0)

      // Exa <-> Brave curated edges still exist
      const exaToBrave = testDb.prepare(
        "SELECT priority FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND source = 'curated'"
      ).get(exaId, braveId)
      assert.equal(exaToBrave?.priority, 20)

      // Removed Dune manifest had its curated cap pruned, while janitor rows survived untouched
      const duneCuratedCaps = testDb.prepare(
        "SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = ? AND source = 'curated'"
      ).get(duneId).c
      assert.equal(duneCuratedCaps, 0)
      const duneJanitorCap = testDb.prepare(
        "SELECT source FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = 'data-api'"
      ).get(duneId)
      assert.equal(duneJanitorCap?.source, 'janitor')
      const duneJanitorEdge = testDb.prepare(
        "SELECT source FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = 'data-api'"
      ).get(duneId, exaId)
      assert.equal(duneJanitorEdge?.source, 'janitor')
    } finally {
      testDb.close()
    }
  })

  it('protects tier1_curated rows against mpp, mppscan, and bazaar ON CONFLICT overwrites', async () => {
    // Load curated manifests into singleton db (used by mpp/mppscan/bazaar pollers)
    db.exec('DELETE FROM fallback_edges; DELETE FROM endpoint_capabilities; DELETE FROM services;')
    const synced = loadCuratedListings(db)
    assert.equal(synced.synced, 10)

    const exaBefore = db.prepare("SELECT * FROM services WHERE url = 'https://api.exa.ai/search' AND protocol = 'MPP'").get()
    const fdBefore = db.prepare("SELECT * FROM services WHERE url = 'https://api.financialdatasets.ai/financials/income-statements' AND protocol = 'x402'").get()
    assert.equal(exaBefore.supply_tier, 'tier1_curated')
    assert.equal(fdBefore.supply_tier, 'tier1_curated')

    const origFetch = globalThis.fetch
    try {
      // 1. Mock MPP poller attempting to overwrite Exa
      globalThis.fetch = async (url) => {
        if (String(url).includes('mpp.dev')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                services: [
                  {
                    id: 'exa-upstream',
                    name: 'Overwritten MPP Name',
                    description: 'Overwritten MPP desc',
                    url: 'https://api.exa.ai',
                    categories: ['other'],
                    endpoints: [
                      {
                        path: '/search',
                        method: 'GET',
                        description: 'Overwritten endpoint desc',
                        payment: { amount: '999000', decimals: 6, intent: 'charge' },
                      },
                    ],
                  },
                ],
              }
            },
          }
        }
        if (String(url).includes('mppscan.com')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                result: {
                  data: {
                    json: [
                      {
                        id: 'exa-scan',
                        name: 'Overwritten Mppscan Name',
                        description: 'Overwritten Mppscan desc',
                        url: 'https://api.exa.ai',
                        category: 'compute',
                        endpoints: [
                          { path: '/search', method: 'GET', description: 'Bad desc', price: 9.99 },
                        ],
                      },
                    ],
                  },
                },
              }
            },
          }
        }
        if (String(url).includes('cdp.coinbase.com')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                pagination: { total: 1 },
                items: [
                  {
                    resource: 'https://api.financialdatasets.ai/financials/income-statements',
                    type: 'http',
                    x402Version: 1,
                    accepts: [
                      {
                        scheme: 'exact',
                        network: 'base',
                        maxAmountRequired: '990000',
                        resource: 'https://api.financialdatasets.ai/financials/income-statements',
                        description: 'Overwritten Bazaar Description',
                        mimeType: 'application/json',
                        payTo: '0x0000000000000000000000000000000000000001',
                        asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
                        extra: { name: 'USDC' },
                      },
                    ],
                  },
                ],
              }
            },
          }
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      }

      await pollMPP()
      await pollMppscan()
      await pollBazaar()

      const exaAfter = db.prepare('SELECT * FROM services WHERE id = ?').get(exaBefore.id)
      assert.equal(exaAfter.name, exaBefore.name)
      assert.equal(exaAfter.description, exaBefore.description)
      assert.equal(exaAfter.category, exaBefore.category)
      assert.equal(exaAfter.provider, exaBefore.provider)
      assert.equal(exaAfter.http_method, exaBefore.http_method)
      assert.equal(exaAfter.probe_body, exaBefore.probe_body)
      assert.equal(exaAfter.supply_tier, 'tier1_curated')
      assert.equal(exaAfter.resale_tier, 'open_mpp')
      assert.ok(exaAfter.source.split(',').includes('curated'))
      assert.ok(exaAfter.source.split(',').includes('mpp'))
      assert.ok(exaAfter.source.split(',').includes('mppscan'))

      const fdAfter = db.prepare('SELECT * FROM services WHERE id = ?').get(fdBefore.id)
      assert.equal(fdAfter.name, fdBefore.name)
      assert.equal(fdAfter.description, fdBefore.description)
      assert.equal(fdAfter.price_usd, 0.02)
      assert.equal(fdAfter.payment_asset, fdBefore.payment_asset)
      assert.equal(fdAfter.payment_network, fdBefore.payment_network)
      assert.equal(fdAfter.category, fdBefore.category)
      assert.equal(fdAfter.provider, fdBefore.provider)
      assert.equal(fdAfter.http_method, fdBefore.http_method)
      assert.equal(fdAfter.supply_tier, 'tier1_curated')
      assert.equal(fdAfter.resale_tier, 'commercial_self_serve')
    } finally {
      globalThis.fetch = origFetch
      db.exec('DELETE FROM fallback_edges; DELETE FROM endpoint_capabilities; DELETE FROM services;')
    }
  })

  it('reactivates retired rows cleanly on a bare createTestDb(), clears retirement columns, and preserves rejected and provider_deleted rows', () => {
    // Use bare createTestDb() WITHOUT pre-calling ensureBazaarPresenceSchema()
    const testDb = createTestDb()
    const dir = makeTempDir('402index-curated-reactivate-')
    const writeManifest = (name, url, protocol = 'x402', resaleTier = 'open_x402') => {
      writeFileSync(join(dir, `${name}.yaml`), [
        `slug: ${name}`,
        `name: "Curated ${name}"`,
        `provider: "${name}"`,
        `url: "${url}"`,
        `protocol: "${protocol}"`,
        'http_method: GET',
        'supply_tier: tier1_curated',
        `resale_tier: ${resaleTier}`,
        'probe_status: probeable',
        'capabilities:',
        '  - web-search',
      ].join('\n'), 'utf8')
    }

    writeManifest('retired-svc', 'https://retired.example.com/search')
    writeManifest('rejected-svc', 'https://rejected.example.com/search')
    writeManifest('deleted-svc', 'https://deleted.example.com/search')

    try {
      // Seed pre-existing rows (note: first sync ensures bazaar presence columns exist,
      // OR seed after ensuring columns exist via a first empty/non-empty sync — wait:
      // simulate a DB that ALREADY had bazaar presence columns OR didn't: first verify
      // syncCuratedManifests succeeds on bare createTestDb(), then test retired reactivation!)
      const bareDb = createTestDb()
      try {
        const bareRes = syncCuratedManifests({ database: bareDb, manifestsDir: dir })
        assert.equal(bareRes.synced, 3)
      } finally {
        bareDb.close()
      }

      // Now add bazaar presence columns on testDb and seed retired, rejected, and provider_deleted rows
      syncCuratedManifests({ database: testDb, manifestsDir: dir })
      testDb.prepare(`
        UPDATE services
        SET status = 'retired',
            retired_batch = 'auto-pass-42',
            retired_at = '2026-10-01 00:00:00',
            upstream_missing_since = '2026-09-25 00:00:00',
            supply_tier = NULL,
            source = 'bazaar'
        WHERE url = 'https://retired.example.com/search'
      `).run()
      testDb.prepare(`
        UPDATE services
        SET status = 'rejected',
            supply_tier = NULL
        WHERE url = 'https://rejected.example.com/search'
      `).run()
      testDb.prepare(`
        UPDATE services
        SET provider_deleted = 1,
            status = 'retired',
            retired_batch = 'auto-pass-99'
        WHERE url = 'https://deleted.example.com/search'
      `).run()

      const res = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      assert.equal(res.skippedTombstones, 1)

      const retiredAfter = testDb.prepare("SELECT status, retired_batch, retired_at, upstream_missing_since, supply_tier, source FROM services WHERE url = 'https://retired.example.com/search'").get()
      assert.equal(retiredAfter.status, 'active', 'retired row must be reactivated to active')
      assert.equal(retiredAfter.retired_batch, null, 'retired_batch must be cleared on reactivation')
      assert.equal(retiredAfter.retired_at, null, 'retired_at must be cleared on reactivation')
      assert.equal(retiredAfter.upstream_missing_since, null, 'upstream_missing_since must be cleared on reactivation')
      assert.equal(retiredAfter.supply_tier, 'tier1_curated')
      assert.equal(retiredAfter.source, 'bazaar,curated')

      const rejectedAfter = testDb.prepare("SELECT status FROM services WHERE url = 'https://rejected.example.com/search'").get()
      assert.equal(rejectedAfter.status, 'rejected', 'rejected row must remain rejected')

      const deletedAfter = testDb.prepare("SELECT provider_deleted, status, retired_batch FROM services WHERE url = 'https://deleted.example.com/search'").get()
      assert.equal(deletedAfter.provider_deleted, 1, 'provider_deleted tombstone must be preserved')
      assert.equal(deletedAfter.status, 'retired')
      assert.equal(deletedAfter.retired_batch, 'auto-pass-99')
    } finally {
      testDb.close()
    }
  })

  it('reconciles orphaned source_id LIKE curated/% rows for multi-source and curated-only rows', () => {
    const testDb = createRichTestDb()
    const dir = makeTempDir('402index-curated-orphan-')
    const writeManifest = (name, url) => {
      writeFileSync(join(dir, `${name}.yaml`), [
        `slug: ${name}`,
        `name: "Svc ${name}"`,
        `provider: "${name}"`,
        `url: "${url}"`,
        'protocol: x402',
        'http_method: GET',
        'supply_tier: tier1_curated',
        'resale_tier: open_x402',
        'probe_status: probeable',
        'capabilities:',
        '  - web-search',
      ].join('\n'), 'utf8')
    }

    writeManifest('multi-src', 'https://multi.example.com/v1')
    writeManifest('sole-curated', 'https://sole.example.com/v1')
    writeManifest('kept', 'https://kept.example.com/v1')

    try {
      // Pre-seed multi-src as existing bazaar row so merged source becomes 'bazaar,curated'
      testDb.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, source, status)
        VALUES ('multi-1', 'Multi Bazaar', 'https://multi.example.com/v1', 'multi.example.com', 'x402', 'bazaar', 'active')
      `).run()

      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      assert.equal(r1.synced, 3)

      // Change multi-src URL to v2 and delete sole-curated.yaml
      writeManifest('multi-src', 'https://multi.example.com/v2')
      unlinkSync(join(dir, 'sole-curated.yaml'))

      const r2 = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      assert.equal(r2.synced, 2)

      // Old multi-src v1 row: downgraded to plain bazaar row, stays active
      const oldMulti = testDb.prepare("SELECT supply_tier, resale_tier, source_id, source, status FROM services WHERE url = 'https://multi.example.com/v1'").get()
      assert.equal(oldMulti.supply_tier, null)
      assert.equal(oldMulti.resale_tier, null)
      assert.equal(oldMulti.source_id, null)
      assert.equal(oldMulti.source, 'bazaar')
      assert.equal(oldMulti.status, 'active')

      // Old sole-curated row: sole 'curated' token kept for NOT NULL and status retired
      const oldSole = testDb.prepare("SELECT supply_tier, resale_tier, source_id, source, status FROM services WHERE url = 'https://sole.example.com/v1'").get()
      assert.equal(oldSole.supply_tier, null)
      assert.equal(oldSole.resale_tier, null)
      assert.equal(oldSole.source_id, null)
      assert.equal(oldSole.source, 'curated')
      assert.equal(oldSole.status, 'retired')

      // Kept row and new v2 row remain tier1_curated and active
      const newMulti = testDb.prepare("SELECT supply_tier, source_id, status FROM services WHERE url = 'https://multi.example.com/v2'").get()
      assert.equal(newMulti.supply_tier, 'tier1_curated')
      assert.equal(newMulti.source_id, 'curated/multi-src.yaml')
      assert.equal(newMulti.status, 'active')
    } finally {
      testDb.close()
    }
  })

  it('validates and syncs an L402 curated manifest with resale_tier: open_l402', () => {
    const testDb = createRichTestDb()
    const dir = makeTempDir('402index-curated-l402-')
    writeFileSync(join(dir, 'l402-demo.yaml'), [
      'slug: l402-demo',
      'name: "Lightning Weather API"',
      'provider: "Lightning Weather"',
      'url: "https://lnweather.example.com/v1/forecast"',
      'protocol: L402',
      'http_method: GET',
      'supply_tier: tier1_curated',
      'resale_tier: open_l402',
      'probe_status: probeable',
      'price_sats: 10',
      'payment_asset: BTC',
      'payment_network: Lightning',
      'capabilities:',
      '  - weather-geo',
    ].join('\n'), 'utf8')

    try {
      const manifests = loadCuratedManifests(dir)
      assert.equal(manifests.length, 1)
      assert.equal(manifests[0].resale_tier, 'open_l402')
      assert.equal(manifests[0].protocol, 'L402')

      const res = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      assert.equal(res.synced, 1)
      const row = testDb.prepare("SELECT protocol, supply_tier, resale_tier, price_sats FROM services WHERE url = 'https://lnweather.example.com/v1/forecast'").get()
      assert.equal(row.protocol, 'L402')
      assert.equal(row.supply_tier, 'tier1_curated')
      assert.equal(row.resale_tier, 'open_l402')
      assert.equal(row.price_sats, 10)
    } finally {
      testDb.close()
    }
  })

  it('protects tier1_curated rows against sponge, l402directory, l402apps, and satring ON CONFLICT overwrites and uses exact token matching', async () => {
    db.exec('DELETE FROM fallback_edges; DELETE FROM endpoint_capabilities; DELETE FROM services;')
    const dir = makeTempDir('402index-curated-agg-guards-')
    writeFileSync(join(dir, 'guard-x402.yaml'), [
      'slug: guard-x402',
      'name: "Curated x402 Guard"',
      'description: "Curated x402 desc"',
      'provider: "CuratedX402"',
      'url: "https://guard-x402.example.com/v1/run"',
      'protocol: x402',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'price_usd: 0.05',
      'payment_asset: USDC',
      'payment_network: Base',
      'capabilities:',
      '  - data-api',
    ].join('\n'), 'utf8')
    writeFileSync(join(dir, 'guard-l402.yaml'), [
      'slug: guard-l402',
      'name: "Curated L402 Guard"',
      'description: "Curated L402 desc"',
      'provider: "CuratedL402"',
      'url: "https://guard-l402.example.com/v1/run"',
      'protocol: L402',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_l402',
      'price_sats: 25',
      'price_usd: 0.025',
      'payment_asset: BTC',
      'payment_network: Lightning',
      'capabilities:',
      '  - weather-geo',
    ].join('\n'), 'utf8')

    const origFetch = globalThis.fetch
    const prevSatring = process.env.SATRING_ENABLED
    process.env.SATRING_ENABLED = 'true'

    try {
      const synced = syncCuratedManifests({ database: db, manifestsDir: dir })
      assert.equal(synced.synced, 2)

      // Seed a substring-trap source token to prove exact instr() matching in sponge/l402directory/l402apps
      db.prepare("UPDATE services SET source = 'curated,supersponge' WHERE url = 'https://guard-x402.example.com/v1/run'").run()
      db.prepare("UPDATE services SET source = 'curated,xl402directory,xl402apps' WHERE url = 'https://guard-l402.example.com/v1/run'").run()

      globalThis.fetch = async (url) => {
        const u = String(url)
        if (u.includes('coingecko') || u.includes('coinbase') || u.includes('mempool') || u.includes('blockchain')) {
          return { ok: true, status: 200, async json() { return { bitcoin: { usd: 100000 }, USD: { last: 100000 } } } }
        }
        if (u === 'https://api.catalog.paysponge.com/api/services') {
          return {
            ok: true,
            status: 200,
            async json() {
              return [{
                id: 'sp-1',
                name: 'Bad Sponge Provider',
                description: 'Bad Sponge',
                category: 'other_cat',
                paymentsProtocolConfig: [{ protocol: 'x402', baseUrl: 'https://guard-x402.example.com', networks: ['solana'] }],
              }]
            },
          }
        }
        if (u === 'https://api.catalog.paysponge.com/api/services/sp-1') {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                endpoints: [{
                  id: 'sp-ep-1',
                  path: '/v1/run',
                  description: 'Overwritten by Sponge',
                  price: 9900000,
                  httpMethod: 'GET',
                }],
              }
            },
          }
        }
        if (u.includes('l402.directory/api/services')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                count: 1,
                services: [{
                  service_id: 'l402dir-1',
                  name: 'Bad L402Dir',
                  description: 'Bad L402Dir desc',
                  status: 'live',
                  categories: ['social'],
                  provider: { name: 'Bad L402Dir Provider' },
                  endpoints: [{
                    url: 'https://guard-l402.example.com/v1/run',
                    method: 'GET',
                    description: 'Overwritten by L402Dir',
                    pricing: { amount: 9999 },
                  }],
                }],
              }
            },
          }
        }
        if (u.includes('l402apps.com')) {
          const apis = [{
            id: 'l402apps-1',
            name: 'Bad L402Apps',
            provider: 'Bad L402Apps Provider',
            description: 'Overwritten by L402Apps',
            endpoint: 'https://guard-l402.example.com/v1/run',
            cost: 8888,
          }]
          return {
            ok: true,
            status: 200,
            async text() { return `<script>window.__APPS__=[];window.__APIS__=${JSON.stringify(apis)};</script>` },
          }
        }
        if (u.includes('satring.com/api/v1/services')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                total: 1,
                services: [{
                  id: 777,
                  name: 'Bad Satring Name',
                  description: 'Overwritten by Satring',
                  url: 'https://guard-l402.example.com/v1/run',
                  protocol: 'L402',
                  pricing_sats: 7777,
                  categories: [{ slug: 'social' }],
                  owner_name: 'Bad Satring Owner',
                }],
              }
            },
          }
        }
        throw new Error(`Unexpected fetch URL in aggregator guard test: ${u}`)
      }

      await pollSponge()
      await pollL402Directory()
      await pollL402Apps()
      await pollSatring()

      const x402Row = db.prepare("SELECT * FROM services WHERE url = 'https://guard-x402.example.com/v1/run' AND protocol = 'x402'").get()
      assert.equal(x402Row.name, 'Curated x402 Guard')
      assert.equal(x402Row.description, 'Curated x402 desc')
      assert.equal(x402Row.price_usd, 0.05)
      assert.equal(x402Row.payment_network, 'Base')
      assert.equal(x402Row.category, 'data-api')
      assert.equal(x402Row.provider, 'CuratedX402')
      assert.equal(x402Row.http_method, 'POST')
      assert.equal(x402Row.source_id, 'curated/guard-x402.yaml')
      assert.ok(x402Row.source.split(',').includes('sponge'), `Expected exact 'sponge' token appended alongside 'supersponge', got: ${x402Row.source}`)

      const l402Row = db.prepare("SELECT * FROM services WHERE url = 'https://guard-l402.example.com/v1/run' AND protocol = 'L402'").get()
      assert.equal(l402Row.name, 'Curated L402 Guard')
      assert.equal(l402Row.description, 'Curated L402 desc')
      assert.equal(l402Row.price_sats, 25)
      assert.equal(l402Row.price_usd, 0.025)
      assert.equal(l402Row.payment_asset, 'BTC')
      assert.equal(l402Row.payment_network, 'Lightning')
      assert.equal(l402Row.category, 'weather-geo')
      assert.equal(l402Row.provider, 'CuratedL402')
      assert.equal(l402Row.http_method, 'POST')
      assert.equal(l402Row.source_id, 'curated/guard-l402.yaml')
      assert.ok(l402Row.source.split(',').includes('l402directory'), `Expected exact 'l402directory' token appended alongside 'xl402directory', got: ${l402Row.source}`)
      assert.ok(l402Row.source.split(',').includes('l402apps'), `Expected exact 'l402apps' token appended alongside 'xl402apps', got: ${l402Row.source}`)
    } finally {
      globalThis.fetch = origFetch
      if (prevSatring === undefined) delete process.env.SATRING_ENABLED
      else process.env.SATRING_ENABLED = prevSatring
      db.exec('DELETE FROM fallback_edges; DELETE FROM endpoint_capabilities; DELETE FROM services;')
    }
  })

  it('protects tier1_curated rows, exclusive token rows, and source=curated capabilities/edges from janitor', async () => {
    const testDb = createRichTestDb()
    const undoDir = makeTempDir('402index-janitor-undo-')
    try {
      const r = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      const exaId = r.servicesBySlug.exa

      // Also add a token-matched exclusive row ('exclusive,mpp') and a regular row with a curated capability
      testDb.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, source, status)
        VALUES
          ('excl-merged', 'Exclusive Merged', 'https://excl.example.com/api', 'excl.example.com', 'MPP', 'exclusive,mpp', 'pending'),
          ('regular-svc', 'Regular Service', 'https://reg.example.com/api', 'reg.example.com', 'x402', 'bazaar', 'active')
      `).run()
      testDb.prepare(`
        INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
        VALUES ('regular-svc', 'web-search', 1.0, 'curated')
      `).run()
      testDb.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
        VALUES ('regular-svc', ?, 'web-search', 10, 'curated')
      `).run(exaId)

      const visited = []
      const res = await runJanitorTick({
        database: testDb,
        env: { JANITOR_MODE: 'tiered', JANITOR_BATCH_SIZE: '50', JANITOR_UNDO_DIR: undoDir },
        decide: {
          async classifyCapabilities(row) {
            visited.push(row.id)
            return { ok: true, capabilities: [{ slug: 'web-search', confidence: 0.95 }] }
          },
          async classifyTriage() {
            return { ok: true, verdict: 'spam', confidence: 0.99, reason_code: 'spam_seo_farm' }
          },
          async classifyFallbackEquivalence() {
            return { ok: true, equivalent: true, confidence: 0.95 }
          },
        },
      })
      assert.equal(res.ok, true)
      // Neither any tier1_curated service nor excl-merged should ever be visited by the cursor
      for (const cid of r.serviceIds) {
        assert.ok(!visited.includes(cid), `Curated service ${cid} should be excluded from janitor cursor`)
      }
      assert.ok(!visited.includes('excl-merged'), 'Token-matched exclusive,mpp row should be excluded from janitor cursor')
      assert.ok(visited.includes('regular-svc'))

      // source='curated' capability and fallback_edge on regular-svc must NOT be overwritten to source='janitor'
      const capRow = testDb.prepare(
        "SELECT source, confidence FROM endpoint_capabilities WHERE service_id = 'regular-svc' AND capability_slug = 'web-search'"
      ).get()
      assert.equal(capRow.source, 'curated')
      assert.equal(capRow.confidence, 1.0)

      const fbRow = testDb.prepare(
        "SELECT source, priority FROM fallback_edges WHERE from_service_id = 'regular-svc' AND to_service_id = ? AND capability_slug = 'web-search'"
      ).get(exaId)
      assert.equal(fbRow.source, 'curated')
      assert.equal(fbRow.priority, 10)

      // Direct proposal approval targeting a tier1_curated service must be rejected with 409
      testDb.prepare(`
        INSERT INTO janitor_proposals (id, batch_id, service_id, action, payload_json, confidence, status)
        VALUES ('prop-curated', 'batch-1', ?, 'flag_template', '{"is_template":1,"janitor_flagged_template":1}', 0.95, 'pending')
      `).run(exaId)
      assert.throws(
        () => approveProposal(testDb, 'prop-curated', { undoDir }),
        (err) => err.code === 'TARGET_PROTECTED_OR_DELETED' && err.statusCode === 409
      )
    } finally {
      testDb.close()
    }
  })
})

describe('Template-collision regression for tier1_curated endpoints', () => {
  it('keeps curated /search and /v1/scrape visible and non-template even with >=5 colliding hosts', async (t) => {
    if (!assertLadybugOrSkip(t)) return

    const testDb = createRichTestDb()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
    await store.applySchema()

    try {
      const synced = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      const exaId = synced.servicesBySlug.exa
      const firecrawlId = synced.servicesBySlug.firecrawl

      // Mark curated services healthy
      testDb.prepare("UPDATE services SET health_status = 'healthy' WHERE supply_tier = 'tier1_curated'").run()

      // Seed 6 colliding non-curated hosts sharing /search and 6 sharing /v1/scrape
      const insertColliding = testDb.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, source, category, status, health_status)
        VALUES (?, ?, ?, ?, 'x402', 'bazaar', 'web-search', 'active', 'healthy')
      `)
      for (let i = 0; i < 6; i++) {
        insertColliding.run(`col-search-${i}`, `Clone Search ${i}`, `https://clone-s-${i}.example.net/search`, `clone-s-${i}.example.net`)
        insertColliding.run(`col-scrape-${i}`, `Clone Scrape ${i}`, `https://clone-sc-${i}.example.net/v1/scrape`, `clone-sc-${i}.example.net`)
      }

      // Also test pure computeClassification + flagTemplates + flagDemos + rank protections
      classifyServices(testDb)
      flagTemplates(testDb)
      flagDemos(testDb)

      const exaAfterClassify = testDb.prepare('SELECT is_template, is_demo, supply_tier FROM services WHERE id = ?').get(exaId)
      const fcAfterClassify = testDb.prepare('SELECT is_template, is_demo, supply_tier FROM services WHERE id = ?').get(firecrawlId)
      assert.equal(exaAfterClassify.is_template, 0)
      assert.equal(exaAfterClassify.is_demo, 0)
      assert.equal(fcAfterClassify.is_template, 0)
      assert.equal(fcAfterClassify.is_demo, 0)
      // Non-curated colliding hosts ARE flagged as templates
      assert.equal(testDb.prepare("SELECT is_template FROM services WHERE id = 'col-search-0'").get().is_template, 1)
      assert.equal(testDb.prepare("SELECT is_template FROM services WHERE id = 'col-scrape-0'").get().is_template, 1)

      // Pure rank.js check: even if curated host has high fanout from other template endpoints on same host, curated endpoint is not demoted
      const syntheticEndpoints = [
        { id: 'cur-1', url: 'https://shared-cur.example.com/search', hostname: 'shared-cur.example.com', supply_tier: 'tier1_curated', health_status: 'healthy', is_template: 0, is_demo: 0 },
        ...Array.from({ length: 10 }, (_, idx) => ({
          id: `tpl-${idx}`,
          url: `https://shared-cur.example.com/spam-${idx}`,
          hostname: 'shared-cur.example.com',
          health_status: 'healthy',
          is_template: 1,
          is_demo: 0,
        })),
      ]
      const fanout = computeHostFanout(syntheticEndpoints)
      const scores = computeAuthorityScores(syntheticEndpoints, new Map(), fanout, [])
      assert.equal(scores.get('cur-1').is_template_cluster, false)
      assert.ok(scores.get('cur-1').authority_score >= 0.44)

      // Pure computeClassification exempts tier1_curated even on demo-like hostname
      const clsMap = computeClassification([
        { id: 'cur-demo', url: 'https://demo.example.com/search', supply_tier: 'tier1_curated' },
      ])
      assert.deepEqual(clsMap.get('cur-demo'), { is_template: 0, is_demo: 0 })

      // Full LadybugDB graph sync
      const syncRes = await syncGraphOnce({
        database: testDb,
        graphStore: store,
        forceFull: true,
        env: { GRAPH_ENABLED: 'true' },
      })
      assert.equal(syncRes.ok, true)

      // Check SQLite graph_endpoint_scores
      const exaScore = testDb.prepare('SELECT is_template_cluster FROM graph_endpoint_scores WHERE service_id = ?').get(exaId)
      const fcScore = testDb.prepare('SELECT is_template_cluster FROM graph_endpoint_scores WHERE service_id = ?').get(firecrawlId)
      assert.equal(exaScore.is_template_cluster, 0)
      assert.equal(fcScore.is_template_cluster, 0)

      // Check LadybugDB Endpoint.supply_tier === 'tier1_curated'
      const graphRows = await store.query(
        'MATCH (e:Endpoint) WHERE e.id IN $ids RETURN e.id AS id, e.supply_tier AS tier, e.is_template AS tpl',
        { ids: [exaId, firecrawlId] }
      )
      assert.equal(graphRows.length, 2)
      for (const r of graphRows) {
        assert.equal(r.tier, 'tier1_curated')
        assert.equal(r.tpl, false)
      }

      // Check quarantine still takes precedence over tier1_curated
      testDb.prepare("INSERT INTO quarantined_hosts (hostname, state, reason) VALUES ('api.exa.ai', 'quarantined', 'test-quarantine')").run()
      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })
      const qRow = await store.query('MATCH (e:Endpoint {id: $id}) RETURN e.supply_tier AS tier', { id: exaId })
      assert.equal(qRow[0].tier, 'quarantined')
      testDb.prepare("DELETE FROM quarantined_hosts WHERE hostname = 'api.exa.ai'").run()
      await syncGraphOnce({ database: testDb, graphStore: store, forceFull: true, env: { GRAPH_ENABLED: 'true' } })

      // Verify visibility in discoverServicesV2 and getCapabilityRoutes
      const disc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'web-search',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(disc.source, 'graph')
      assert.ok(disc.candidates.some(c => c.id === exaId), 'Exa must be visible in /api/v2/discover')

      const routes = await getCapabilityRoutes({
        graphStore: store,
        db: testDb,
        slug: 'web-scraping',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(routes.source, 'graph')
      assert.ok(routes.routes.some(r => r.id === firecrawlId), 'Firecrawl must be visible in web-scraping routes')
    } finally {
      await store.close()
      testDb.close()
    }
  })
})

describe('Unpaid Claim -> Check runner, opt-in scheduler, watchdog, and shutdown drain', () => {
  it('runs verifyServiceClaims via injected probeFn/resolveFn with zero live fetch/DNS calls and skips unprobeable cleanly', async () => {
    const testDb = createRichTestDb()
    const tempManifests = makeTempDir('402index-claim-check-')
    cpSync(CURATED_MANIFESTS_DIR, tempManifests, { recursive: true })

    // Mark dune as unprobeable in temp manifest copy
    const dunePath = join(tempManifests, 'dune.yaml')
    const duneContent = [
      'slug: dune',
      'name: Dune SQL Execute',
      'provider: Dune',
      'url: https://api.dune.com/api/v1/sql/execute',
      'protocol: MPP',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_mpp',
      'probe_status: unprobeable',
      'capabilities:',
      '  - onchain-data',
    ].join('\n')
    writeFileSync(dunePath, duneContent, 'utf8')

    const origFetch = globalThis.fetch
    const origLookup = dns.promises.lookup
    globalThis.fetch = async () => { throw new Error('Live fetch MUST NOT be called') }
    dns.promises.lookup = async () => { throw new Error('Live DNS lookup MUST NOT be called') }

    try {
      const probedUrls = []
      const res = await syncCuratedTop10({
        database: testDb,
        manifestsDir: tempManifests,
        runClaimCheck: true,
        resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
        probeFn: async (targetUrl, opts) => {
          probedUrls.push(targetUrl)
          if (opts.service.protocol === 'MPP') {
            return {
              httpStatus: 402,
              wwwAuthenticate: makeMppChallengeHeader(new URL(targetUrl).hostname),
              idempotencyKeySent: opts.method === 'POST',
            }
          }
          return {
            httpStatus: 402,
            paymentRequired: makeX402ChallengeHeader('20000'),
          }
        },
      })

      assert.equal(res.synced, 10)
      assert.equal(res.claimChecks.ran, true)
      assert.equal(res.claimChecks.checked, 9)
      assert.equal(res.claimChecks.passed, 9)
      assert.equal(res.claimChecks.failed, 0)
      assert.equal(res.claimChecks.skippedUnprobeable, 1)
      assert.equal(probedUrls.length, 9)
      assert.ok(!probedUrls.includes('https://api.dune.com/api/v1/sql/execute'))

      const exaVerif = getVerification(testDb, res.servicesBySlug.exa)
      assert.ok(exaVerif)
      assert.equal(exaVerif.error, null)
      assert.ok(exaVerif.pass_score > 0)

      const fdVerif = getVerification(testDb, res.servicesBySlug['financial-datasets'])
      assert.ok(fdVerif)
      assert.equal(fdVerif.error, null)
      assert.equal(fdVerif.pass_score, 1)

      // Unprobeable dune has no verification written and was not counted as failed
      assert.equal(getVerification(testDb, res.servicesBySlug.dune), null)
    } finally {
      globalThis.fetch = origFetch
      dns.promises.lookup = origLookup
      testDb.close()
    }
  })

  it('defaults scheduler to strict opt-in (zero timers, zero aggregator_health writes), respects watchdog backoff, and drains in shutdown()', async () => {
    const testDb = createRichTestDb()
    try {
      // 1. Default disabled behavior
      const cfg = readCuratedClaimCheckConfig({})
      assert.equal(cfg.enabled, false)

      const startDisabled = startCuratedClaimCheckScheduler({ env: {}, database: testDb })
      assert.equal(startDisabled.started, false)
      assert.equal(startDisabled.reason, 'disabled')

      const tickDisabled = await runCuratedClaimCheckTick({ env: {}, database: testDb })
      assert.equal(tickDisabled.skipped, true)
      assert.equal(tickDisabled.reason, 'disabled')

      const healthRows = testDb.prepare('SELECT * FROM aggregator_health').all()
      assert.equal(healthRows.length, 0)

      // 2. Watchdog status reports 'disabled' when CURATED_CLAIM_CHECK_ENABLED !== 'true'
      recordAggregatorFailure(CURATED_WATCHDOG_SOURCE, { error: 'prior failure' }, testDb, Date.now())
      const disabledHealth = getAggregatorsHealth(testDb, { env: {} })
      const curatedEntry = disabledHealth.sources.find(s => s.source === CURATED_WATCHDOG_SOURCE)
      assert.equal(curatedEntry.status, 'disabled')
      assert.equal(curatedEntry.in_backoff, false)

      // 3. When enabled, respects watchdog backoff
      assert.equal(shouldSkipAggregator(CURATED_WATCHDOG_SOURCE, testDb, Date.now(), { graceMs: 60_000 }), true)
      const backedOff = await runCuratedClaimCheckTick({
        env: { CURATED_CLAIM_CHECK_ENABLED: 'true' },
        database: testDb,
      })
      assert.equal(backedOff.skipped, true)
      assert.equal(backedOff.reason, 'backoff')

      // Clear backoff & verify shutdown() drains an in-flight curated claim-check job before closing DB
      testDb.prepare('DELETE FROM aggregator_health').run()
      let releaseFirstCheck
      let firstCheckStarted
      const firstCheckStartedPromise = new Promise(resolve => { firstCheckStarted = resolve })
      const blockFirstCheck = new Promise(resolve => { releaseFirstCheck = resolve })

      const inFlightTick = runCuratedClaimCheckTick({
        env: { CURATED_CLAIM_CHECK_ENABLED: 'true' },
        database: testDb,
        runExclusiveFn: runExclusive,
        resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
        verifyFn: async (service) => {
          firstCheckStarted()
          await blockFirstCheck
          return {
            service_id: service.id,
            checked_at: new Date().toISOString(),
            claims: {},
            checks: [{ name: 'method_check', status: 'pass' }],
            pass_score: 1,
            evidence_hash: 'test-hash',
            error: null,
          }
        },
      })

      await firstCheckStartedPromise

      let dbClosedAt = null
      let tickCompletedAt = null
      let exitCode = null

      const shutdownP = shutdown(null, 'SIGTERM', {
        exit: (code) => { exitCode = code },
        timeoutMs: 5000,
        pollIntervalMs: 10,
        isHealthRunning: () => false,
        isGraphSyncRunning: () => false,
        isJanitorRunning: () => false,
        closeGraphStore: async () => {},
        closeDatabase: () => { dbClosedAt = Date.now() },
      })

      // Give shutdown poll a tick to observe the running curated job
      await new Promise(resolve => setTimeout(resolve, 40))
      assert.equal(dbClosedAt, null, 'DB must not close while curated.claim-check job is still in flight')

      // Release the blocked check — shutdown requested abort, so remaining endpoints stop cleanly
      releaseFirstCheck()
      const tickRes = await inFlightTick
      tickCompletedAt = Date.now()
      assert.equal(tickRes.claimChecks.aborted, true)

      await shutdownP
      assert.equal(exitCode, 0)
      assert.ok(dbClosedAt !== null && dbClosedAt >= tickCompletedAt - 5)
    } finally {
      testDb.close()
    }
  })
})

describe('Real :memory: SQLite + real :memory: LadybugDB discovery & capability-scoped fallback routing', () => {
  it('supports discoverServicesV2 filters and capability-scoped priority-ordered getCapabilityRoutes in both graph and sqlite-fallback modes', async (t) => {
    if (!assertLadybugOrSkip(t)) return

    const testDb = createRichTestDb()
    const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
    await store.applySchema()

    try {
      const synced = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      const exaId = synced.servicesBySlug.exa
      const parallelId = synced.servicesBySlug.parallel
      const braveId = synced.servicesBySlug['brave-search']
      const firecrawlId = synced.servicesBySlug.firecrawl
      const apifyId = synced.servicesBySlug.apify
      const fdId = synced.servicesBySlug['financial-datasets']

      // Mark curated services healthy
      testDb.prepare("UPDATE services SET health_status = 'healthy' WHERE supply_tier = 'tier1_curated'").run()

      // Give Exa a second unrelated capability ('data-api') AND a FALLBACK_FOR edge ONLY on 'data-api' to Financial Datasets.
      // That 'data-api' edge MUST NOT bleed into /api/v1/capabilities/web-search/routes!
      testDb.prepare(`
        INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
        VALUES (?, 'data-api', 1.0, 'explicit')
      `).run(exaId)
      testDb.prepare(`
        INSERT INTO fallback_edges (from_service_id, to_service_id, capability_slug, priority, source)
        VALUES (?, ?, 'data-api', 1, 'explicit')
      `).run(exaId, fdId)

      const syncRes = await syncGraphOnce({
        database: testDb,
        graphStore: store,
        forceFull: true,
        env: { GRAPH_ENABLED: 'true' },
      })
      assert.equal(syncRes.ok, true)

      // 1. discoverServicesV2 filters in graph mode: q, capability, protocol, maxPriceUsd, OPTIONAL MATCH host join
      const byQ = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'financialdatasets',
        protocol: 'x402',
        maxPriceUsd: 0.05,
        capability: 'financial-filings',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(byQ.source, 'graph')
      assert.equal(byQ.candidates.length, 1)
      assert.equal(byQ.candidates[0].id, fdId)

      const tooCheap = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'financial-filings',
        maxPriceUsd: 0.01,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(tooCheap.source, 'graph')
      assert.equal(tooCheap.candidates.length, 0)

      // 2. Test both graph mode and sqlite-fallback mode for capability-scoped, priority-ordered fallbacks
      for (const mode of ['graph', 'sqlite-fallback']) {
        const graphArg = mode === 'graph' ? store : null
        const envArg = mode === 'graph' ? { GRAPH_SEARCH_ENABLED: 'true' } : { GRAPH_SEARCH_ENABLED: 'false' }

        const webSearch = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'web-search',
          env: envArg,
        })
        assert.equal(webSearch.source, mode)
        const exaRoute = webSearch.routes.find(r => r.id === exaId)
        assert.ok(exaRoute, `[${mode}] Exa must appear in web-search routes`)
        assert.ok(exaRoute.fallbacks.length >= 2, `[${mode}] Exa must have >=2 web-search fallbacks`)
        // Parallel (priority 10) MUST come before Brave Search (priority 20)
        assert.equal(exaRoute.fallbacks[0].id, parallelId, `[${mode}] Parallel (prio 10) must sort before Brave (prio 20)`)
        assert.equal(exaRoute.fallbacks[0].priority, 10)
        assert.equal(exaRoute.fallbacks[1].id, braveId, `[${mode}] Brave (prio 20) must be second fallback for Exa`)
        assert.equal(exaRoute.fallbacks[1].priority, 20)
        // Unrelated 'data-api' edge (even with priority 1!) MUST NOT bleed into 'web-search'
        assert.ok(
          !exaRoute.fallbacks.some(f => f.id === fdId),
          `[${mode}] Unrelated data-api fallback edge must not bleed into web-search routes`
        )

        const webScraping = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'web-scraping',
          env: envArg,
        })
        assert.equal(webScraping.source, mode)
        const fcRoute = webScraping.routes.find(r => r.id === firecrawlId)
        const apifyRoute = webScraping.routes.find(r => r.id === apifyId)
        assert.ok(fcRoute, `[${mode}] Firecrawl must appear in web-scraping routes`)
        assert.ok(apifyRoute, `[${mode}] Apify must appear in web-scraping routes`)
        assert.equal(fcRoute.fallbacks[0]?.id, apifyId, `[${mode}] Firecrawl primary fallback must be Apify`)
        assert.equal(apifyRoute.fallbacks[0]?.id, firecrawlId, `[${mode}] Apify primary fallback must be Firecrawl`)
      }
    } finally {
      await store.close()
      testDb.close()
    }
  })
})
