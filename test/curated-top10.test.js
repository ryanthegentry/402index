import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'node:dns'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, unlinkSync, cpSync, existsSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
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
import { discoverServicesV2, getCapabilityRoutes, getServiceFallbacks } from '../src/queries/graph-search.js'
import { buildCatalogSnapshotAsync, resetCatalogSnapshotState } from '../src/services/catalog-snapshot.js'
import { queryServices } from '../src/queries/services.js'
import { startServer, stopServer } from './helpers/server.js'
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
import { loadListings, loadCuratedListings } from '../src/listings.js'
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

const BECH32_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'
const BECH32_GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]

function bech32Polymod(values) {
  let chk = 1
  for (const v of values) {
    const b = chk >>> 25
    chk = ((chk & 0x1ffffff) << 5) ^ v
    for (let i = 0; i < 5; i++) {
      if ((b >>> i) & 1) chk ^= BECH32_GEN[i]
    }
  }
  return chk
}

function bech32CreateChecksum(hrp, data) {
  const hrpExpanded = []
  for (let i = 0; i < hrp.length; i++) hrpExpanded.push(hrp.charCodeAt(i) >>> 5)
  hrpExpanded.push(0)
  for (let i = 0; i < hrp.length; i++) hrpExpanded.push(hrp.charCodeAt(i) & 31)
  const mod = bech32Polymod([...hrpExpanded, ...data, 0, 0, 0, 0, 0, 0]) ^ 1
  const ret = []
  for (let p = 0; p < 6; p++) ret.push((mod >>> (5 * (5 - p))) & 31)
  return ret
}

function bytesTo5Bit(buf) {
  const out = []
  let acc = 0
  let bits = 0
  for (const byte of buf) {
    acc = (acc << 8) | byte
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out.push((acc >>> bits) & 31)
    }
  }
  if (bits > 0) out.push((acc << (5 - bits)) & 31)
  return out
}

function intTo5Bit(val, count) {
  const out = new Array(count)
  let remaining = val
  for (let i = count - 1; i >= 0; i--) {
    out[i] = remaining & 31
    remaining = Math.floor(remaining / 32)
  }
  return out
}

function writeVarint(value) {
  const bytes = []
  let v = value
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  bytes.push(v & 0x7f)
  return Buffer.from(bytes)
}

function buildV2Macaroon(paymentHashBuf) {
  const identifier = Buffer.alloc(66)
  identifier.writeUInt16BE(0, 0)
  paymentHashBuf.copy(identifier, 2)
  Buffer.alloc(32, 0x42).copy(identifier, 34)
  const sig = Buffer.alloc(32, 0xaa)
  return Buffer.concat([
    Buffer.from([0x02]),
    Buffer.from([0x02]),
    writeVarint(identifier.length),
    identifier,
    Buffer.from([0x00]),
    Buffer.from([0x06]),
    writeVarint(sig.length),
    sig,
    Buffer.from([0x00]),
  ]).toString('base64')
}

function makeBolt11Invoice(sats, paymentHashBuf) {
  const hrp = `lnbc${sats * 10}n`
  const timestamp = 1700000000
  const data = [
    ...intTo5Bit(timestamp, 7),
    1, ...intTo5Bit(52, 2), ...bytesTo5Bit(paymentHashBuf),
    13, ...intTo5Bit(7, 2), ...bytesTo5Bit(Buffer.from('l402', 'utf8')),
    ...new Array(104).fill(0),
  ]
  const checksum = bech32CreateChecksum(hrp, data)
  return `${hrp}1${[...data, ...checksum].map(v => BECH32_CHARSET[v]).join('')}`
}

function makeL402ChallengeHeader(sats = 100) {
  const safeSats = Number.isInteger(sats) && sats > 0 ? sats : 100
  const paymentHash = Buffer.alloc(32, (safeSats % 251) + 1)
  const macaroon = buildV2Macaroon(paymentHash)
  const invoice = makeBolt11Invoice(safeSats, paymentHash)
  return `L402 macaroon="${macaroon}", invoice="${invoice}"`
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

const WAVE1_SLUGS = new Set([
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
])

describe('Curated Group A YAML manifests validation', () => {
  it('loads and validates all production Wave 1 + Wave 2A + Wave 2B + Wave 2C + Wave 2D manifests under JSON_SCHEMA against CANONICAL_CAPABILITIES', () => {
    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    assert.ok(manifests.length >= 190, `Expected >= 190 Wave 1 + Wave 2A + Wave 2B + Wave 2C + Wave 2D curated manifests, got ${manifests.length}`)

    const slugs = new Set(manifests.map(m => m.slug))
    const bySlug = new Map(manifests.map(m => [m.slug, m]))
    for (const s of WAVE1_SLUGS) {
      assert.ok(slugs.has(s), `Missing Wave 1 manifest: ${s}`)
    }

    const isLocusMpp = (m) => m.hostname.endsWith('.mpp.paywithlocus.com')
    const wave2a = manifests.filter(m => !WAVE1_SLUGS.has(m.slug) && m.protocol === 'x402')
    const wave2b = manifests.filter(m => !WAVE1_SLUGS.has(m.slug) && m.protocol === 'MPP' && !isLocusMpp(m))
    const wave2c = manifests.filter(m => !WAVE1_SLUGS.has(m.slug) && m.protocol === 'MPP' && isLocusMpp(m))
    const wave2d = manifests.filter(m => !WAVE1_SLUGS.has(m.slug) && m.protocol === 'L402')
    assert.ok(wave2a.length >= 40, `Expected >= 40 Wave 2A native x402 manifests, got ${wave2a.length}`)
    assert.ok(wave2b.length >= 40 && wave2b.length <= 85, `Expected 40..85 Wave 2B/3A Tempo MPP manifests, got ${wave2b.length}`)
    assert.ok(wave2c.length >= 35 && wave2c.length <= 50, `Expected 35..50 Wave 2C Locus MPP manifests, got ${wave2c.length}`)
    assert.ok(wave2d.length >= 25 && wave2d.length <= 40, `Expected 25..40 Wave 2D native L402 manifests, got ${wave2d.length}`)
    assert.equal(
      WAVE1_SLUGS.size + wave2a.length + wave2b.length + wave2c.length + wave2d.length,
      manifests.length,
      'Every manifest must partition cleanly into Wave 1, Wave 2A (x402), Wave 2B (Tempo MPP), Wave 2C (Locus MPP), or Wave 2D (L402)'
    )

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
        const target = bySlug.get(fb.target)
        assert.ok(target, `Dangling fallback_for target ${fb.target} in ${m.slug}`)
        assert.notEqual(fb.target, m.slug)
        if (m.provider === target.provider) {
          assert.notEqual(
            m.protocol,
            target.protocol,
            `Same-provider fallback_for is only allowed across distinct rails: ${m.slug} (${m.protocol}) -> ${target.slug} (${target.protocol})`
          )
        }
        assert.notEqual(m.hostname, target.hostname, `fallback_for must be cross-host: ${m.slug} -> ${target.slug}`)
        assert.ok(CANONICAL_SET.has(fb.capability))
        assert.ok(m.capabilities.includes(fb.capability), `${m.slug} missing fallback capability ${fb.capability}`)
        assert.ok(target.capabilities.includes(fb.capability), `target ${target.slug} missing fallback capability ${fb.capability}`)
        assert.ok(Number.isInteger(fb.priority) && fb.priority >= 1 && fb.priority <= 1000)
      }
    }

    // Verify Wave 2A native x402 invariants and Wave 1 primary priority preservation
    for (const m of wave2a) {
      assert.equal(m.protocol, 'x402', `Wave 2A manifest ${m.slug} must use protocol x402`)
      assert.equal(m.probe_status, 'probeable', `Wave 2A manifest ${m.slug} must be probeable`)
      const expectedResale = m.provider === 'Financial Datasets' ? 'commercial_self_serve' : 'open_x402'
      assert.equal(m.resale_tier, expectedResale, `Unexpected resale_tier on ${m.slug}`)
      for (const fb of m.fallback_for) {
        if (fb.capability === 'web-search' && ['exa', 'parallel', 'brave-search'].includes(fb.target)) {
          assert.ok(
            fb.priority >= 30,
            `Wave 2A web-search fallback ${m.slug} -> ${fb.target} must use priority >= 30, got ${fb.priority}`
          )
        }
        if (fb.capability === 'web-scraping' && ['firecrawl', 'apify'].includes(fb.target)) {
          assert.ok(
            fb.priority >= 20,
            `Wave 2A web-scraping fallback ${m.slug} -> ${fb.target} must use priority >= 20, got ${fb.priority}`
          )
        }
      }
    }

    // Verify Wave 2B Tempo MPP invariants and Wave 1 / Wave 2A primary priority preservation
    const wave2bMinPriorities = {
      exa: 50,
      parallel: 40,
      'brave-search': 40,
      firecrawl: 20,
      apify: 20,
      'alchemy-rpc-base': 20,
      'zerion-portfolio': 20,
      'financial-datasets': 30,
      'coingecko-simple-price': 30,
      'neynar-cast-search': 30,
    }
    const wave2bProviders = new Set()
    for (const m of wave2b) {
      assert.equal(m.protocol, 'MPP', `Wave 2B manifest ${m.slug} must use protocol MPP`)
      assert.equal(m.resale_tier, 'open_mpp', `Wave 2B manifest ${m.slug} must use resale_tier open_mpp`)
      wave2bProviders.add(m.provider)
      for (const fb of m.fallback_for) {
        const minPrio = wave2bMinPriorities[fb.target]
        if (minPrio !== undefined) {
          assert.ok(
            fb.priority >= minPrio,
            `Wave 2B fallback ${m.slug} -> ${fb.target} must use priority >= ${minPrio}, got ${fb.priority}`
          )
        }
      }
    }
    assert.ok(wave2bProviders.size >= 25, `Expected >= 25 distinct Wave 2B brands, got ${wave2bProviders.size}`)
    assert.equal(bySlug.get('dune-execution-csv')?.probe_status, 'unprobeable')
    assert.equal(bySlug.get('openai-mpp-chat')?.price_usd, null)
    assert.equal(bySlug.get('anthropic-mpp')?.price_usd, null)
    assert.equal(bySlug.get('tempo-storage-put')?.http_method, 'PUT')

    // Verify Wave 2C Locus MPP invariants and Wave 1 / Wave 2A / Wave 2B primary priority preservation
    const wave2cMinPriorities = {
      exa: 60,
      parallel: 50,
      'brave-search': 50,
      'tavily-search': 40,
      firecrawl: 40,
      apify: 40,
      browserbase: 20,
      'kernel-browsers': 20,
      'financial-datasets': 30,
      'coingecko-simple-price': 50,
      'openai-mpp-chat': 40,
      'blockrun-chat': 40,
      'blockrun-images': 40,
      'neynar-cast-search': 50,
      'millionverifier-email': 30,
      'stableenrich-hunter': 30,
    }
    const emailInboxSlugs = new Set(['agentmail', 'agentmail-domains', 'stableemail-inbox-buy', 'stableemail-send'])
    const wave2cProviders = new Set()
    const wave2cHosts = new Set()
    for (const m of wave2c) {
      assert.equal(m.protocol, 'MPP', `Wave 2C manifest ${m.slug} must use protocol MPP`)
      assert.equal(m.resale_tier, 'open_mpp', `Wave 2C manifest ${m.slug} must use resale_tier open_mpp`)
      assert.notEqual(m.provider.toLowerCase(), 'locus', `Wave 2C manifest ${m.slug} must use upstream brand provider, not Locus`)
      assert.notEqual(m.provider.toLowerCase(), 'locus mpp', `Wave 2C manifest ${m.slug} must use upstream brand provider, not Locus MPP`)
      assert.ok(m.hostname.endsWith('.mpp.paywithlocus.com'), `Wave 2C manifest ${m.slug} must use *.mpp.paywithlocus.com host`)
      wave2cProviders.add(m.provider)
      wave2cHosts.add(m.hostname)
      for (const fb of m.fallback_for) {
        const minPrio = wave2cMinPriorities[fb.target]
        if (minPrio !== undefined) {
          assert.ok(
            fb.priority >= minPrio,
            `Wave 2C fallback ${m.slug} -> ${fb.target} must use priority >= ${minPrio}, got ${fb.priority}`
          )
        }
        if (m.provider === 'Hunter' || m.provider === 'ZeroBounce') {
          assert.ok(
            !emailInboxSlugs.has(fb.target),
            `Email verifier ${m.slug} must not be wired as fallback for inbox/send endpoint ${fb.target}`
          )
        }
        if (m.slug === 'deepgram-speak') {
          assert.notEqual(
            fb.target,
            'assemblyai-mpp-transcribe',
            'TTS deepgram-speak must not be wired as fallback for STT assemblyai-mpp-transcribe'
          )
        }
      }
    }
    assert.ok(wave2cProviders.size >= 26, `Expected >= 26 distinct Wave 2C upstream brands, got ${wave2cProviders.size}`)
    assert.ok(wave2cHosts.size >= 28, `Expected >= 28 distinct Wave 2C Locus namespaces, got ${wave2cHosts.size}`)
    for (const meteredSlug of ['mistral-chat', 'grok-chat', 'groq-chat', 'deepseek-chat', 'perplexity-chat', 'deepl-translate', 'replicate-run']) {
      assert.ok(bySlug.has(meteredSlug), `Missing expected Wave 2C manifest: ${meteredSlug}`)
      assert.equal(bySlug.get(meteredSlug).price_usd, null, `Metered Wave 2C manifest ${meteredSlug} must omit price_usd`)
    }

    // Verify Wave 2D native L402 Lightning invariants, priority preservation, and modality safety
    const wave2dMinPriorities = {
      'openai-mpp-chat': 80,
      'blockrun-chat': 80,
      'openrouter-mpp': 70,
      'openai-mpp-responses': 20,
      'fal-mpp-flux': 60,
      'openai-mpp-images': 60,
      'blockrun-images': 60,
      'heygen-mpp-videos': 30,
      'openrouter-mpp-videos': 30,
      'blockrun-videos': 30,
      'elevenlabs-mpp-tts': 60,
      telnyx: 40,
      'coingecko-simple-price': 60,
      'coingecko-mpp-simple-price': 20,
      'blockrun-defillama-prices': 50,
      'heurist-funding': 20,
      exa: 90,
      parallel: 80,
      'brave-search': 80,
      'tavily-search': 50,
      'alchemy-mpp-rpc': 60,
      'alchemy-rpc-base': 40,
      firecrawl: 60,
      apify: 60,
    }
    const bannedL402Hosts = new Set(['llm402.ai', 'maximumsats.com', 'grid.ptsolutions.io', 'routstr.com'])
    const ttsSlugs = new Set(['elevenlabs-mpp-tts', 'deepgram-speak', 'telnyx', 'fish-audio-mpp-tts', 'microsoft-ai-mpp-tts'])
    const fileStorageSlugs = new Set(['pinata-pin-public', 'pinata-mpp-pin', 'tempo-storage-put'])
    const wave2dProviders = new Set()
    const wave2dHosts = new Set()
    for (const m of wave2d) {
      assert.equal(m.protocol, 'L402', `Wave 2D manifest ${m.slug} must use protocol L402`)
      assert.equal(m.resale_tier, 'open_l402', `Wave 2D manifest ${m.slug} must use resale_tier open_l402`)
      assert.equal(m.payment_asset, 'BTC', `Wave 2D manifest ${m.slug} must use payment_asset BTC`)
      assert.equal(m.payment_network, 'Lightning', `Wave 2D manifest ${m.slug} must use payment_network Lightning`)
      assert.equal(m.probe_status, 'probeable', `Wave 2D manifest ${m.slug} must be probeable`)
      assert.ok(!bannedL402Hosts.has(m.hostname), `Wave 2D manifest ${m.slug} must not reference excluded host ${m.hostname}`)
      wave2dProviders.add(m.provider)
      wave2dHosts.add(m.hostname)
      for (const fb of m.fallback_for) {
        const minPrio = wave2dMinPriorities[fb.target]
        if (minPrio !== undefined) {
          assert.ok(
            fb.priority >= minPrio,
            `Wave 2D fallback ${m.slug} -> ${fb.target} must use priority >= ${minPrio}, got ${fb.priority}`
          )
        }
        if (m.slug === 'sats4ai-transcribe') {
          assert.ok(!ttsSlugs.has(fb.target), `STT sats4ai-transcribe must not be wired to TTS ${fb.target}`)
        }
        if (m.slug === 'sats4ai-tts') {
          assert.notEqual(fb.target, 'assemblyai-mpp-transcribe', 'TTS sats4ai-tts must not be wired to STT assemblyai-mpp-transcribe')
        }
        if (m.slug === 'sms4sats-order') {
          assert.notEqual(fb.target, 'stablephone-call', 'SMS OTP sms4sats-order must not be wired to voice call stablephone-call')
        }
        if (m.slug === 'bitrovas-markdown') {
          assert.notEqual(fb.capability, 'ai-inference', 'doc-parse bitrovas-markdown must not be wired to ai-inference')
        }
        if (m.slug === 'satsdns-ddns') {
          assert.ok(!['virustotal-domain', 'builtwith-domain'].includes(fb.target), `DDNS satsdns-ddns must not be wired to reputation/lookup ${fb.target}`)
        }
        if (m.slug === 'certvera-timestamp') {
          assert.ok(!fileStorageSlugs.has(fb.target), `Timestamp certvera-timestamp must not be wired to file storage ${fb.target}`)
        }
        if (m.slug === 'raikiri-btc-fee') {
          assert.ok(
            !['mycelia-gas-eth', 'alchemy-mpp-rpc', 'alchemy-rpc-base'].includes(fb.target),
            `Bitcoin fee oracle raikiri-btc-fee must not be wired to cross-chain target ${fb.target}`
          )
        }
        if (m.slug === 'mycelia-gas-eth') {
          assert.ok(
            !['raikiri-btc-fee', 'alchemy-mpp-rpc', 'alchemy-rpc-base'].includes(fb.target),
            `Ethereum gas oracle mycelia-gas-eth must not be wired to unrelated target ${fb.target}`
          )
        }
      }
    }
    assert.ok(wave2dProviders.size >= 12, `Expected >= 12 distinct verified Wave 2D L402 providers, got ${wave2dProviders.size}`)
    assert.ok(wave2dHosts.size >= 12, `Expected >= 12 distinct verified Wave 2D L402 hosts, got ${wave2dHosts.size}`)

    // Category=video & q=llm402 discoverability invariants
    const sats4aiVideo = bySlug.get('sats4ai-video')
    assert.ok(sats4aiVideo, 'Missing Wave 2D manifest: sats4ai-video')
    assert.equal(sats4aiVideo.category, 'video', 'sats4ai-video must set category: video')
    assert.ok(sats4aiVideo.capabilities.includes('media-gen'), 'sats4ai-video must include media-gen capability')

    const sats4aiText = bySlug.get('sats4ai-text')
    assert.ok(sats4aiText, 'Missing Wave 2D manifest: sats4ai-text')
    assert.ok((sats4aiText.description || '').toLowerCase().includes('llm402'), 'sats4ai-text description must mention llm402 for q=llm402 discovery')

    for (const variableSlug of ['sats4ai-text', 'sats4ai-image', 'sats4ai-video', 'sats4ai-tts', 'sats4ai-transcribe', 'sats4ai-translate', 'sats4ai-remove-bg', 'verdict-answer-gate', 'verdict-triage', 'sms4sats-order', 'certvera-timestamp']) {
      assert.ok(bySlug.has(variableSlug), `Missing expected Wave 2D manifest: ${variableSlug}`)
      assert.equal(bySlug.get(variableSlug).price_sats, null, `Variable/USD-pegged Wave 2D manifest ${variableSlug} must omit price_sats`)
    }
    for (const fixedSlug of ['sats4ai-music', 'mycelia-btc-usd', 'satspipe-fear-greed', 'bitrovas-psbtcheck', 'satsentry-utxo-hygiene', 'compute-oracle-a100', 'satsdns-ddns', 'raikiri-btc-fee', 'satring-analytics', 'lightning-enable-extract']) {
      assert.ok(bySlug.has(fixedSlug), `Missing expected fixed-sats Wave 2D manifest: ${fixedSlug}`)
      assert.ok(Number.isInteger(bySlug.get(fixedSlug).price_sats) && bySlug.get(fixedSlug).price_sats > 0, `Fixed-sats Wave 2D manifest ${fixedSlug} must specify positive integer price_sats`)
    }

    // Verify specific audited Wave 1 endpoints and sample Wave 2A probe URLs
    assert.equal(bySlug.get('exa').url, 'https://api.exa.ai/search')
    assert.equal(bySlug.get('parallel').url, 'https://parallelmpp.dev/api/search')
    assert.equal(bySlug.get('brave-search').url, 'https://search.agent.s.brave.app/res/v1/web/search')
    assert.equal(
      resolveProbeUrl(bySlug.get('brave-search').url, bySlug.get('brave-search').input_schema),
      'https://search.agent.s.brave.app/res/v1/web/search?q=bitcoin'
    )
    assert.equal(bySlug.get('firecrawl').url, 'https://api.firecrawl.dev/v1/x402/scrape')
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
    assert.equal(
      resolveProbeUrl(bySlug.get('coingecko-simple-price').url, bySlug.get('coingecko-simple-price').input_schema),
      'https://pro-api.coingecko.com/api/v3/x402/simple/price?ids=bitcoin&vs_currencies=usd'
    )
    assert.equal(
      bySlug.get('blockrun-defillama-prices').url,
      'https://blockrun.ai/api/v1/defillama/prices/coingecko:bitcoin'
    )

    // CoinMarketCap curated manifest clarity & flexible identifier queries (#659)
    const cmcQuotes = bySlug.get('coinmarketcap-quotes')
    assert.ok(cmcQuotes, 'Missing curated manifest: coinmarketcap-quotes')
    const cmcQuotesSchema = JSON.parse(cmcQuotes.input_schema)
    assert.equal(cmcQuotesSchema.properties?.symbol?.type, 'string')
    assert.equal(cmcQuotesSchema.properties?.slug?.type, 'string')
    assert.equal(cmcQuotesSchema.properties?.id?.type, 'string')
    assert.equal(
      Array.isArray(cmcQuotesSchema.required) && cmcQuotesSchema.required.includes('symbol'),
      false,
      'coinmarketcap-quotes must not require symbol so callers can query by slug or id'
    )
    assert.equal(
      resolveProbeUrl(cmcQuotes.url, cmcQuotes.input_schema),
      'https://pro-api.coinmarketcap.com/x402/v3/cryptocurrency/quotes/latest?symbol=BTC'
    )

    const cmcDexPairs = bySlug.get('coinmarketcap-dex-pairs')
    assert.ok(cmcDexPairs, 'Missing curated manifest: coinmarketcap-dex-pairs')
    const cmcDexPairsSchema = JSON.parse(cmcDexPairs.input_schema)
    const contractDesc = cmcDexPairsSchema.properties?.contract_address?.description || ''
    assert.match(contractDesc, /pool|pair/i, 'coinmarketcap-dex-pairs contract_address must document DEX pool/pair semantics')
    assert.match(contractDesc, /erc-?20|token/i, 'coinmarketcap-dex-pairs contract_address must clarify it is not an ERC-20 token address')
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

  it('rejects unresolved pathname template tokens on probeable manifests while allowing colon literals and satisfied pathParams', () => {
    const mkManifest = (url, extras = '') => [
      'slug: alpha',
      'name: Alpha API',
      'provider: Alpha',
      `url: "${url}"`,
      'protocol: x402',
      'http_method: GET',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'probe_status: probeable',
      'capabilities:',
      '  - finance-pricing',
      extras,
    ].filter(Boolean).join('\n')

    const rejectCases = [
      ['curly {ticker} without pathParams', mkManifest('https://api.example.com/v1/tickers/{ticker}')],
      ['hyphenated {ip-address} without pathParams', mkManifest('https://api.example.com/v1/ip/{ip-address}')],
      ['hyphenated %7Bcik-number%7D without pathParams', mkManifest('https://api.example.com/v1/sec/%7Bcik-number%7D')],
      ['hyphenated /:ip-address without pathParams', mkManifest('https://api.example.com/v1/ip/:ip-address')],
      ['percent-encoded %7Bticker%7D without pathParams', mkManifest('https://api.example.com/v1/tickers/%7Bticker%7D')],
      ['whole-segment /:ticker without pathParams', mkManifest('https://api.example.com/v1/tickers/:ticker')],
      ['empty string pathParams value', mkManifest('https://api.example.com/v1/tickers/{ticker}', 'input_schema:\n  pathParams:\n    ticker: "   "')],
      ['object descriptor in pathParams', mkManifest('https://api.example.com/v1/tickers/{ticker}', 'input_schema:\n  pathParams:\n    ticker:\n      type: string')],
      ['partial pathParams missing second token', mkManifest('https://api.example.com/v1/{network}/tokens/{address}', 'input_schema:\n  pathParams:\n    network: base')],
    ]

    for (const [label, content] of rejectCases) {
      const dir = makeTempDir('402index-tpl-reject-')
      writeFileSync(join(dir, 'alpha.yaml'), content, 'utf8')
      assert.throws(
        () => loadCuratedManifests(dir),
        /path|template|param/i,
        `Expected loadCuratedManifests to reject: ${label}`
      )
    }

    const acceptCases = [
      ['segment-internal colon literal coingecko:bitcoin', mkManifest('https://api.example.com/prices/coingecko:bitcoin')],
      ['segment-internal colon literal ethereum:0xabc', mkManifest('https://api.example.com/tokens/ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913')],
      ['curly {ticker} satisfied by string pathParams', mkManifest('https://api.example.com/v1/tickers/{ticker}', 'input_schema:\n  pathParams:\n    ticker: AAPL')],
      ['hyphenated {ip-address} satisfied by string pathParams', mkManifest('https://api.example.com/v1/ip/{ip-address}', 'input_schema:\n  pathParams:\n    ip-address: 8.8.8.8')],
      ['hyphenated /:cik-number satisfied by string pathParams', mkManifest('https://api.example.com/v1/sec/:cik-number', 'input_schema:\n  pathParams:\n    cik-number: "0000320193"')],
      ['whole-segment /:id satisfied by numeric pathParams', mkManifest('https://api.example.com/v1/items/:id', 'input_schema:\n  pathParams:\n    id: 42')],
      ['percent-encoded %7Bticker%7D satisfied by pathParams', mkManifest('https://api.example.com/v1/tickers/%7Bticker%7D', 'input_schema:\n  pathParams:\n    ticker: AAPL')],
      ['unresolved token allowed when probe_status is unprobeable', mkManifest('https://api.example.com/v1/tickers/{ticker}').replace('probe_status: probeable', 'probe_status: unprobeable')],
    ]

    for (const [label, content] of acceptCases) {
      const dir = makeTempDir('402index-tpl-accept-')
      writeFileSync(join(dir, 'alpha.yaml'), content, 'utf8')
      const loaded = loadCuratedManifests(dir)
      assert.equal(loaded.length, 1, `Expected loadCuratedManifests to accept: ${label}`)
    }
  })

  it('enforces bidirectional capability alignment on fallback_for edges', () => {
    const mk = (slug, url, caps, fallbackFor = '') => [
      `slug: ${slug}`,
      `name: "${slug}"`,
      `provider: "${slug}"`,
      `url: "${url}"`,
      'protocol: x402',
      'http_method: GET',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'probe_status: probeable',
      'capabilities:',
      ...caps.map(c => `  - ${c}`),
      fallbackFor,
    ].filter(Boolean).join('\n')

    // Case 1: capability missing from declaring manifest
    const dir1 = makeTempDir('402index-fb-decl-')
    writeFileSync(join(dir1, 'primary.yaml'), mk('primary', 'https://primary.example.com/v1', ['web-search']), 'utf8')
    writeFileSync(
      join(dir1, 'secondary.yaml'),
      mk('secondary', 'https://secondary.example.com/v1', ['web-scraping'], 'fallback_for:\n  - target: primary\n    capability: web-search\n    priority: 10'),
      'utf8'
    )
    assert.throws(
      () => loadCuratedManifests(dir1),
      /capability/i,
      'Expected rejection when fallback_for.capability is missing from declaring manifest capabilities'
    )

    // Case 2: capability missing from target manifest
    const dir2 = makeTempDir('402index-fb-target-')
    writeFileSync(join(dir2, 'primary.yaml'), mk('primary', 'https://primary.example.com/v1', ['web-scraping']), 'utf8')
    writeFileSync(
      join(dir2, 'secondary.yaml'),
      mk('secondary', 'https://secondary.example.com/v1', ['web-search'], 'fallback_for:\n  - target: primary\n    capability: web-search\n    priority: 10'),
      'utf8'
    )
    assert.throws(
      () => loadCuratedManifests(dir2),
      /capability/i,
      'Expected rejection when fallback_for.capability is missing from target manifest capabilities'
    )

    // Case 3: capability present on both manifests -> accepted
    const dir3 = makeTempDir('402index-fb-ok-')
    writeFileSync(join(dir3, 'primary.yaml'), mk('primary', 'https://primary.example.com/v1', ['web-search']), 'utf8')
    writeFileSync(
      join(dir3, 'secondary.yaml'),
      mk('secondary', 'https://secondary.example.com/v1', ['web-search', 'web-scraping'], 'fallback_for:\n  - target: primary\n    capability: web-search\n    priority: 10'),
      'utf8'
    )
    const loaded = loadCuratedManifests(dir3)
    assert.equal(loaded.length, 2)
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

    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    const expectedCount = manifests.length
    const expectedCaps = manifests.reduce((n, m) => n + m.capabilities.length, 0)
    const expectedFallbacks = manifests.reduce((n, m) => n + m.fallback_for.length, 0)

    try {
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      assert.equal(r1.synced, expectedCount)
      assert.equal(r1.created, expectedCount)
      assert.equal(r1.updated, 0)
      assert.equal(r1.skippedTombstones, 0)

      // Backdate updated_at across all three tables so any accidental write is immediately detectable
      testDb.exec("UPDATE services SET updated_at = '2020-01-01 00:00:00'")
      testDb.exec("UPDATE endpoint_capabilities SET updated_at = '2020-01-01 00:00:00'")
      testDb.exec("UPDATE fallback_edges SET updated_at = '2020-01-01 00:00:00'")

      // Second sync is fully idempotent with zero SQLite writes
      const changesBefore = testDb.prepare('SELECT total_changes() AS c').get().c
      const r2 = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      const changesAfter = testDb.prepare('SELECT total_changes() AS c').get().c
      assert.equal(changesAfter - changesBefore, 0, 'unchanged second sync must execute 0 SQLite row writes')
      assert.equal(r2.synced, expectedCount)
      assert.equal(r2.created, 0)
      assert.equal(r2.updated, 0)
      assert.equal(r2.skippedTombstones, 0)
      assert.equal(r2.capabilitiesUpserted, 0)
      assert.equal(r2.capabilitiesPruned, 0)
      assert.equal(r2.fallbacksUpserted, 0)
      assert.equal(r2.fallbacksPruned, 0)

      assert.equal(
        testDb.prepare("SELECT COUNT(*) AS c FROM services WHERE updated_at != '2020-01-01 00:00:00'").get().c,
        0,
        'unchanged sync must preserve services.updated_at'
      )
      assert.equal(
        testDb.prepare("SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE updated_at != '2020-01-01 00:00:00'").get().c,
        0,
        'unchanged sync must preserve endpoint_capabilities.updated_at'
      )
      assert.equal(
        testDb.prepare("SELECT COUNT(*) AS c FROM fallback_edges WHERE updated_at != '2020-01-01 00:00:00'").get().c,
        0,
        'unchanged sync must preserve fallback_edges.updated_at'
      )

      const serviceCount = testDb.prepare("SELECT COUNT(*) AS c FROM services WHERE supply_tier = 'tier1_curated'").get().c
      assert.equal(serviceCount, expectedCount)

      const capCount = testDb.prepare("SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE source = 'curated'").get().c
      assert.equal(capCount, expectedCaps)

      const fbCount = testDb.prepare("SELECT COUNT(*) AS c FROM fallback_edges WHERE source = 'curated'").get().c
      assert.equal(fbCount, expectedFallbacks)

      // Verify zero SQLite triggers were added
      const triggerCount = testDb.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'").get().c
      assert.equal(triggerCount, 0)

      // Verify fallback_edges direction and Wave 1 primary priority preservation:
      // Exa primary (from_service_id) -> Parallel (prio 10), Brave (prio 20), then Wave 2A (prio >= 30)
      const exaId = r2.servicesBySlug.exa
      const parallelId = r2.servicesBySlug.parallel
      const braveId = r2.servicesBySlug['brave-search']
      const exaFallbacks = testDb.prepare(`
        SELECT to_service_id, capability_slug, priority, source
        FROM fallback_edges
        WHERE from_service_id = ?
        ORDER BY priority ASC
      `).all(exaId)
      assert.ok(exaFallbacks.length >= 2)
      assert.deepEqual(exaFallbacks.slice(0, 2), [
        { to_service_id: parallelId, capability_slug: 'web-search', priority: 10, source: 'curated' },
        { to_service_id: braveId, capability_slug: 'web-search', priority: 20, source: 'curated' },
      ])
      for (const extra of exaFallbacks.slice(2)) {
        assert.ok(extra.priority >= 30, `Wave 2A Exa fallback must have priority >= 30, got ${extra.priority}`)
      }

      assert.equal(fetchCalled, false)
    } finally {
      globalThis.fetch = origFetch
      testDb.close()
    }
  })

  it('uses idx_services_curated_source_id for GLOB curated/* lookups and excludes decoys', () => {
    const testDb = createRichTestDb()
    try {
      testDb.prepare(`
        INSERT INTO services (id, name, url, hostname, protocol, source, source_id, status)
        VALUES
          ('c-1', 'Curated 1', 'https://c1.example.test/api', 'c1.example.test', 'x402', 'curated', 'curated/alpha.yaml', 'active'),
          ('c-2', 'Curated 2', 'https://c2.example.test/api', 'c2.example.test', 'MPP', 'mpp,curated', 'curated/beta.yaml', 'active'),
          ('d-1', 'Decoy exact', 'https://d1.example.test/api', 'd1.example.test', 'x402', 'bazaar', 'curated', 'active'),
          ('d-2', 'Decoy upper', 'https://d2.example.test/api', 'd2.example.test', 'x402', 'bazaar', 'CURATED/upper.yaml', 'active'),
          ('d-3', 'Decoy nested', 'https://d3.example.test/api', 'd3.example.test', 'x402', 'bazaar', 'other/curated/nested.yaml', 'active'),
          ('d-4', 'Decoy null', 'https://d4.example.test/api', 'd4.example.test', 'x402', 'bazaar', NULL, 'active')
      `).run()

      const sql = "SELECT id, url, protocol, source, status FROM services WHERE source_id GLOB 'curated/*'"
      const planText = testDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r => r.detail).join('\n')
      assert.ok(
        planText.includes('SEARCH services USING INDEX idx_services_curated_source_id'),
        `expected SEARCH services USING INDEX idx_services_curated_source_id, got:\n${planText}`
      )
      const matched = testDb.prepare(sql).all().map(r => r.id).sort()
      assert.deepEqual(matched, ['c-1', 'c-2'])
    } finally {
      testDb.close()
    }
  })

  it('does not churn domain_verified=1 rows with divergent custom fields on unchanged re-sync', () => {
    const testDb = createRichTestDb()
    const dir = makeTempDir('402index-curated-dv-nochurn-')
    writeFileSync(join(dir, 'alpha.yaml'), [
      'slug: alpha',
      'name: "Manifest Alpha"',
      'description: "Manifest description"',
      'provider: "Manifest Provider"',
      'url: "https://alpha-dv.example.test/v1"',
      'protocol: x402',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'probe_status: probeable',
      'category: web-search',
      'price_usd: 0.01',
      'price_sats: 10',
      'payment_asset: USDC',
      'payment_network: Base',
      'capabilities:',
      '  - web-search',
    ].join('\n'), 'utf8')

    try {
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      const alphaId = r1.servicesBySlug.alpha
      assert.ok(alphaId)

      testDb.prepare(`
        UPDATE services SET
          domain_verified = 1,
          name = 'Verified Custom Name',
          description = 'Verified Custom Desc',
          category = 'custom-cat',
          price_usd = 0.99,
          price_sats = 999,
          payment_asset = 'CUSTOM',
          payment_network = 'CustomNet',
          http_method = 'GET',
          provider = 'Verified Corp',
          source = 'bazaar,curated',
          updated_at = '2020-01-01 00:00:00'
        WHERE id = ?
      `).run(alphaId)
      testDb.exec("UPDATE endpoint_capabilities SET updated_at = '2020-01-01 00:00:00'")

      const changesBefore = testDb.prepare('SELECT total_changes() AS c').get().c
      const r2 = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      const changesAfter = testDb.prepare('SELECT total_changes() AS c').get().c

      assert.equal(changesAfter - changesBefore, 0, 'domain_verified=1 divergent row must execute 0 SQLite writes on re-sync')
      assert.equal(r2.synced, 1)
      assert.equal(r2.updated, 0)
      assert.equal(r2.skippedTombstones, 0)
      assert.equal(r2.capabilitiesUpserted, 0)
      assert.equal(r2.capabilitiesPruned, 0)

      const row = testDb.prepare('SELECT * FROM services WHERE id = ?').get(alphaId)
      assert.equal(row.name, 'Verified Custom Name')
      assert.equal(row.description, 'Verified Custom Desc')
      assert.equal(row.category, 'custom-cat')
      assert.equal(row.price_usd, 0.99)
      assert.equal(row.price_sats, 999)
      assert.equal(row.payment_asset, 'CUSTOM')
      assert.equal(row.payment_network, 'CustomNet')
      assert.equal(row.http_method, 'GET')
      assert.equal(row.provider, 'Verified Corp')
      assert.equal(row.updated_at, '2020-01-01 00:00:00')
      assert.equal(
        testDb.prepare("SELECT COUNT(*) AS c FROM endpoint_capabilities WHERE service_id = ? AND source = 'curated'").get(alphaId).c,
        1
      )
    } finally {
      testDb.close()
    }
  })

  it('triggers real SQLite writes when individual repairable or mutable fields diverge in curated sync', () => {
    const testDb = createRichTestDb()
    const dir = makeTempDir('402index-curated-repairs-')
    writeFileSync(join(dir, 'primary.yaml'), [
      'slug: primary',
      'name: "Primary API"',
      'description: "Primary description"',
      'provider: "Primary Co"',
      'url: "https://primary-rep.example.test/v1"',
      'protocol: x402',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'probe_status: probeable',
      'category: web-search',
      'price_usd: 0.01',
      'price_sats: 10',
      'payment_asset: USDC',
      'payment_network: Base',
      'probe_body: \'{"q":"test"}\'',
      'input_schema:',
      '  type: object',
      '  properties:',
      '    q:',
      '      type: string',
      'output_schema:',
      '  type: object',
      'capabilities:',
      '  - web-search',
    ].join('\n'), 'utf8')
    writeFileSync(join(dir, 'backup.yaml'), [
      'slug: backup',
      'name: "Backup API"',
      'description: "Backup description"',
      'provider: "Backup Co"',
      'url: "https://backup-rep.example.test/v1"',
      'protocol: x402',
      'http_method: GET',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'probe_status: probeable',
      'capabilities:',
      '  - web-search',
      'fallback_for:',
      '  - target: primary',
      '    capability: web-search',
      '    priority: 15',
    ].join('\n'), 'utf8')

    try {
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      const primaryId = r1.servicesBySlug.primary
      const backupId = r1.servicesBySlug.backup

      const mutations = [
        {
          label: 'upstream_missing_since',
          mutate: () => testDb.prepare("UPDATE services SET upstream_missing_since = '2026-01-01 00:00:00' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT upstream_missing_since FROM services WHERE id = ?').get(primaryId).upstream_missing_since, null)
          },
        },
        {
          label: 'is_template = 1',
          mutate: () => testDb.prepare('UPDATE services SET is_template = 1 WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT is_template FROM services WHERE id = ?').get(primaryId).is_template, 0)
          },
        },
        {
          label: 'is_demo = 1',
          mutate: () => testDb.prepare('UPDATE services SET is_demo = 1 WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT is_demo FROM services WHERE id = ?').get(primaryId).is_demo, 0)
          },
        },
        {
          label: 'status = retired',
          mutate: () => testDb.prepare("UPDATE services SET status = 'retired', retired_batch = 'b1', retired_at = '2026-01-01' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            const row = testDb.prepare('SELECT status, retired_batch, retired_at FROM services WHERE id = ?').get(primaryId)
            assert.equal(row.status, 'active')
            assert.equal(row.retired_batch, null)
            assert.equal(row.retired_at, null)
          },
        },
        {
          label: 'status = pending',
          mutate: () => testDb.prepare("UPDATE services SET status = 'pending' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT status FROM services WHERE id = ?').get(primaryId).status, 'active')
          },
        },
        {
          label: 'status = NULL',
          mutate: () => testDb.prepare('UPDATE services SET status = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT status FROM services WHERE id = ?').get(primaryId).status, 'active')
          },
        },
        {
          label: 'source = bazaar',
          mutate: () => testDb.prepare("UPDATE services SET source = 'bazaar' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT source FROM services WHERE id = ?').get(primaryId).source, 'bazaar,curated')
          },
        },
        {
          label: 'source = empty string',
          mutate: () => testDb.prepare("UPDATE services SET source = '' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT source FROM services WHERE id = ?').get(primaryId).source, 'curated')
          },
        },
        {
          label: 'name drift',
          mutate: () => testDb.prepare("UPDATE services SET name = 'Stale Name' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT name FROM services WHERE id = ?').get(primaryId).name, 'Primary API')
          },
        },
        {
          label: 'NULL -> non-NULL description',
          mutate: () => testDb.prepare('UPDATE services SET description = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT description FROM services WHERE id = ?').get(primaryId).description, 'Primary description')
          },
        },
        {
          label: 'category drift',
          mutate: () => testDb.prepare("UPDATE services SET category = 'other' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT category FROM services WHERE id = ?').get(primaryId).category, 'web-search')
          },
        },
        {
          label: 'price_usd drift',
          mutate: () => testDb.prepare('UPDATE services SET price_usd = 0.99 WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT price_usd FROM services WHERE id = ?').get(primaryId).price_usd, 0.01)
          },
        },
        {
          label: 'price_sats drift',
          mutate: () => testDb.prepare('UPDATE services SET price_sats = 999 WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT price_sats FROM services WHERE id = ?').get(primaryId).price_sats, 10)
          },
        },
        {
          label: 'payment_asset drift',
          mutate: () => testDb.prepare("UPDATE services SET payment_asset = 'ETH' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT payment_asset FROM services WHERE id = ?').get(primaryId).payment_asset, 'USDC')
          },
        },
        {
          label: 'payment_network drift',
          mutate: () => testDb.prepare("UPDATE services SET payment_network = 'Solana' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT payment_network FROM services WHERE id = ?').get(primaryId).payment_network, 'Base')
          },
        },
        {
          label: 'http_method drift',
          mutate: () => testDb.prepare("UPDATE services SET http_method = 'GET' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT http_method FROM services WHERE id = ?').get(primaryId).http_method, 'POST')
          },
        },
        {
          label: 'provider drift',
          mutate: () => testDb.prepare("UPDATE services SET provider = 'Other Co' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT provider FROM services WHERE id = ?').get(primaryId).provider, 'Primary Co')
          },
        },
        {
          label: 'NULL -> non-NULL input_schema',
          mutate: () => testDb.prepare('UPDATE services SET input_schema = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.ok(testDb.prepare('SELECT input_schema FROM services WHERE id = ?').get(primaryId).input_schema)
          },
        },
        {
          label: 'NULL -> non-NULL output_schema',
          mutate: () => testDb.prepare('UPDATE services SET output_schema = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.ok(testDb.prepare('SELECT output_schema FROM services WHERE id = ?').get(primaryId).output_schema)
          },
        },
        {
          label: 'probe_body drift',
          mutate: () => testDb.prepare('UPDATE services SET probe_body = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT probe_body FROM services WHERE id = ?').get(primaryId).probe_body, '{"q":"test"}')
          },
        },
        {
          label: 'probe_status drift',
          mutate: () => testDb.prepare("UPDATE services SET probe_status = 'unprobeable' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT probe_status FROM services WHERE id = ?').get(primaryId).probe_status, 'probeable')
          },
        },
        {
          label: 'hostname drift',
          mutate: () => testDb.prepare('UPDATE services SET hostname = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT hostname FROM services WHERE id = ?').get(primaryId).hostname, 'primary-rep.example.test')
          },
        },
        {
          label: 'source_id drift',
          mutate: () => testDb.prepare("UPDATE services SET source_id = 'curated/old.yaml' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT source_id FROM services WHERE id = ?').get(primaryId).source_id, 'curated/primary.yaml')
          },
        },
        {
          label: 'supply_tier drift',
          mutate: () => testDb.prepare('UPDATE services SET supply_tier = NULL WHERE id = ?').run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT supply_tier FROM services WHERE id = ?').get(primaryId).supply_tier, 'tier1_curated')
          },
        },
        {
          label: 'resale_tier drift',
          mutate: () => testDb.prepare("UPDATE services SET resale_tier = 'open_mpp' WHERE id = ?").run(primaryId),
          verify: (res) => {
            assert.equal(res.updated, 1)
            assert.equal(testDb.prepare('SELECT resale_tier FROM services WHERE id = ?').get(primaryId).resale_tier, 'open_x402')
          },
        },
        {
          label: 'capability confidence drift',
          mutate: () => testDb.prepare("UPDATE endpoint_capabilities SET confidence = 0.5 WHERE service_id = ? AND capability_slug = 'web-search'").run(primaryId),
          verify: (res) => {
            assert.equal(res.capabilitiesUpserted, 1)
            assert.equal(testDb.prepare("SELECT confidence FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = 'web-search'").get(primaryId).confidence, 1.0)
          },
        },
        {
          label: 'capability source drift',
          mutate: () => testDb.prepare("UPDATE endpoint_capabilities SET source = 'janitor' WHERE service_id = ? AND capability_slug = 'web-search'").run(primaryId),
          verify: (res) => {
            assert.equal(res.capabilitiesUpserted, 1)
            assert.equal(testDb.prepare("SELECT source FROM endpoint_capabilities WHERE service_id = ? AND capability_slug = 'web-search'").get(primaryId).source, 'curated')
          },
        },
        {
          label: 'fallback priority drift',
          mutate: () => testDb.prepare("UPDATE fallback_edges SET priority = 99 WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = 'web-search'").run(primaryId, backupId),
          verify: (res) => {
            assert.equal(res.fallbacksUpserted, 1)
            assert.equal(testDb.prepare("SELECT priority FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = 'web-search'").get(primaryId, backupId).priority, 15)
          },
        },
        {
          label: 'fallback source drift',
          mutate: () => testDb.prepare("UPDATE fallback_edges SET source = 'janitor' WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = 'web-search'").run(primaryId, backupId),
          verify: (res) => {
            assert.equal(res.fallbacksUpserted, 1)
            assert.equal(testDb.prepare("SELECT source FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = 'web-search'").get(primaryId, backupId).source, 'curated')
          },
        },
      ]

      for (const { label, mutate, verify } of mutations) {
        mutate()
        const before = testDb.prepare('SELECT total_changes() AS c').get().c
        const res = syncCuratedManifests({ database: testDb, manifestsDir: dir })
        const after = testDb.prepare('SELECT total_changes() AS c').get().c
        assert.ok(after - before > 0, `mutation "${label}" must trigger a real SQLite write`)
        verify(res)

        // Immediately following clean sync writes 0 rows
        const beforeClean = testDb.prepare('SELECT total_changes() AS c').get().c
        const clean = syncCuratedManifests({ database: testDb, manifestsDir: dir })
        const afterClean = testDb.prepare('SELECT total_changes() AS c').get().c
        assert.equal(afterClean - beforeClean, 0, `post-"${label}" clean sync must execute 0 writes`)
        assert.equal(clean.updated, 0)
        assert.equal(clean.capabilitiesUpserted, 0)
        assert.equal(clean.fallbacksUpserted, 0)
      }
    } finally {
      testDb.close()
    }
  })

  it('ensureCuratedColumnsSchema succeeds on a minimal services table lacking source_id', () => {
    const minDb = new Database(':memory:')
    try {
      minDb.exec('CREATE TABLE services (id TEXT PRIMARY KEY, name TEXT)')
      assert.doesNotThrow(() => ensureCuratedColumnsSchema(minDb))
      const colNames = minDb.prepare('PRAGMA table_info(services)').all().map(c => c.name)
      assert.ok(colNames.includes('supply_tier'))
      assert.ok(colNames.includes('resale_tier'))
      const idx = minDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_services_curated_source_id'").get()
      assert.equal(idx, undefined, 'index must not be created when source_id column is absent')
    } finally {
      minDb.close()
    }
  })

  it('loadListings() runs in one transaction with zero-write idempotency, post-commit embedFn dispatch, and error isolation', async () => {
    const memDb = createTestDb()
    const dir = makeTempDir('402index-exclusive-listings-')
    const writeListing = (file, body) => writeFileSync(join(dir, file), body, 'utf8')

    writeListing('svc-a.yaml', [
      'name: "Exclusive A"',
      'description: "First exclusive listing"',
      'url: "https://excl-a.example.test/v1"',
      'protocol: L402',
      'price_sats: 25',
      'price_usd: 0.02',
      'payment_asset: BTC',
      'payment_network: Lightning',
      'category: tools',
      'provider: "Provider A"',
      'input:',
      '  type: object',
      'output:',
      '  type: object',
    ].join('\n'))
    writeListing('svc-b.yaml', [
      'name: "Exclusive B"',
      'description: "Second exclusive listing"',
      'url: "https://excl-b.example.test/v1"',
      'protocol: x402',
      'price_usd: 0.05',
      'category: data',
      'provider: "Provider B"',
    ].join('\n'))

    try {
      // 1. First load: wraps in a single transaction and schedules embedFn once per new row after commit
      let txnCalls = 0
      const origTransaction = memDb.transaction.bind(memDb)
      memDb.transaction = (fn) => {
        txnCalls++
        return origTransaction(fn)
      }

      const embeddedIds = []
      const embedFn = async (id) => {
        embeddedIds.push(id)
      }

      const loaded1 = loadListings(memDb, { listingsDir: dir, embedFn })
      assert.equal(loaded1, 2)
      assert.equal(txnCalls, 1, 'loadListings must open exactly one database.transaction()')
      assert.equal(embeddedIds.length, 0, 'embedFn must be deferred via setImmediate after transaction commit')

      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(embeddedIds.length, 2, 'embedFn must fire once per newly inserted listing')

      // 2. Unchanged re-run (even when registered_at === updated_at AND when source/source_id differ):
      //    0 SQLite writes, 0 embedFn calls, updated_at preserved, loaded count preserved
      memDb.prepare("UPDATE services SET registered_at = '2020-01-01 00:00:00', updated_at = '2020-01-01 00:00:00', source = 'bazaar', source_id = 'other-source-id' WHERE url = 'https://excl-a.example.test/v1'").run()
      memDb.prepare("UPDATE services SET registered_at = '2020-01-01 00:00:00', updated_at = '2020-01-01 00:00:00' WHERE url = 'https://excl-b.example.test/v1'").run()

      embeddedIds.length = 0
      const changesBefore2 = memDb.prepare('SELECT total_changes() AS c').get().c
      const loaded2 = loadListings(memDb, { listingsDir: dir, embedFn })
      const changesAfter2 = memDb.prepare('SELECT total_changes() AS c').get().c

      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(loaded2, 2)
      assert.equal(changesAfter2 - changesBefore2, 0, 'unchanged loadListings re-run must execute 0 SQLite writes')
      assert.equal(embeddedIds.length, 0, 'unchanged loadListings re-run must schedule 0 embedFn calls')
      assert.equal(
        memDb.prepare("SELECT COUNT(*) AS c FROM services WHERE updated_at != '2020-01-01 00:00:00'").get().c,
        0,
        'unchanged loadListings re-run must preserve updated_at'
      )

      // 3. Updating a field triggers a real write and updates updated_at without calling embedFn
      writeListing('svc-a.yaml', [
        'name: "Exclusive A Updated"',
        'description: "First exclusive listing"',
        'url: "https://excl-a.example.test/v1"',
        'protocol: L402',
        'price_sats: 25',
        'price_usd: 0.02',
        'payment_asset: BTC',
        'payment_network: Lightning',
        'category: tools',
        'provider: "Provider A"',
        'input:',
        '  type: object',
        'output:',
        '  type: object',
      ].join('\n'))

      embeddedIds.length = 0
      const changesBefore3 = memDb.prepare('SELECT total_changes() AS c').get().c
      const loaded3 = loadListings(memDb, { listingsDir: dir, embedFn })
      const changesAfter3 = memDb.prepare('SELECT total_changes() AS c').get().c
      await new Promise((resolve) => setImmediate(resolve))

      assert.equal(loaded3, 2)
      assert.equal(changesAfter3 - changesBefore3, 1, 'updating 1 listing must execute exactly 1 SQLite write')
      assert.equal(embeddedIds.length, 0, 'updating an existing listing must not schedule embedFn')
      const updatedA = memDb.prepare("SELECT name, updated_at FROM services WHERE url = 'https://excl-a.example.test/v1'").get()
      assert.equal(updatedA.name, 'Exclusive A Updated')
      assert.notEqual(updatedA.updated_at, '2020-01-01 00:00:00')

      // Verify the remaining 10 diff-guarded columns in loadListings() each trigger a real write
      const listingMutations = [
        ['description', 'UPDATE services SET description = NULL WHERE url = ?', 'First exclusive listing'],
        ['price_sats', 'UPDATE services SET price_sats = 999 WHERE url = ?', 25],
        ['price_usd', 'UPDATE services SET price_usd = 9.99 WHERE url = ?', 0.02],
        ['payment_asset', "UPDATE services SET payment_asset = 'ETH' WHERE url = ?", 'BTC'],
        ['payment_network', "UPDATE services SET payment_network = 'Base' WHERE url = ?", 'Lightning'],
        ['category', "UPDATE services SET category = 'other' WHERE url = ?", 'tools'],
        ['input_schema', 'UPDATE services SET input_schema = NULL WHERE url = ?', '{"type":"object"}'],
        ['output_schema', 'UPDATE services SET output_schema = NULL WHERE url = ?', '{"type":"object"}'],
        ['provider', 'UPDATE services SET provider = NULL WHERE url = ?', 'Provider A'],
        ['hostname', 'UPDATE services SET hostname = NULL WHERE url = ?', 'excl-a.example.test'],
      ]
      for (const [col, mutateSql, expectedVal] of listingMutations) {
        memDb.prepare(mutateSql).run('https://excl-a.example.test/v1')
        embeddedIds.length = 0
        const beforeCol = memDb.prepare('SELECT total_changes() AS c').get().c
        loadListings(memDb, { listingsDir: dir, embedFn })
        const afterCol = memDb.prepare('SELECT total_changes() AS c').get().c
        await new Promise((resolve) => setImmediate(resolve))
        assert.equal(afterCol - beforeCol, 1, `loadListings must update when ${col} differs`)
        assert.equal(embeddedIds.length, 0, `updating ${col} must not schedule embedFn`)
        const row = memDb.prepare(`SELECT ${col} AS val FROM services WHERE url = ?`).get('https://excl-a.example.test/v1')
        assert.equal(row.val, expectedVal)
      }

      // 4. Error isolation: malformed YAML + invalid protocol DB CHECK error do not abort valid new listing
      writeListing('malformed.yaml', ':\n  - [unclosed')
      writeListing('bad-protocol.yaml', [
        'name: "Invalid Protocol"',
        'url: "https://bad-proto.example.test/v1"',
        'protocol: INVALID_PROTO',
      ].join('\n'))
      writeListing('svc-c.yaml', [
        'name: "Exclusive C"',
        'url: "https://excl-c.example.test/v1"',
        'protocol: MPP',
        'category: search',
      ].join('\n'))

      embeddedIds.length = 0
      const loaded4 = loadListings(memDb, { listingsDir: dir, embedFn })
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(loaded4, 3, 'valid listings must still load when malformed YAML and per-row DB errors exist')
      assert.equal(embeddedIds.length, 1, 'only newly inserted valid svc-c should trigger embedFn')
      const svcC = memDb.prepare("SELECT id, name FROM services WHERE url = 'https://excl-c.example.test/v1'").get()
      assert.equal(svcC?.name, 'Exclusive C')
      assert.equal(embeddedIds[0], svcC.id)

      // 5. Zero valid listings parsed skips opening a transaction
      const emptyDir = makeTempDir('402index-empty-listings-')
      writeFileSync(join(emptyDir, 'featured.yaml'), 'featured_urls: []\n', 'utf8')
      writeFileSync(join(emptyDir, 'broken.yaml'), ':\n  - [broken', 'utf8')
      const txnBeforeEmpty = txnCalls
      const loadedEmpty = loadListings(memDb, { listingsDir: emptyDir, embedFn })
      assert.equal(loadedEmpty, 0)
      assert.equal(txnCalls, txnBeforeEmpty, 'zero valid listings must skip opening database.transaction()')

      // 6. Transaction throw schedules 0 embedFn calls
      const throwDir = makeTempDir('402index-throw-listings-')
      writeFileSync(join(throwDir, 'svc-d.yaml'), [
        'name: "Exclusive D"',
        'url: "https://excl-d.example.test/v1"',
        'protocol: x402',
      ].join('\n'), 'utf8')

      memDb.transaction = (fn) => () => {
        origTransaction(() => {
          fn()
          throw new Error('simulated commit failure')
        })()
      }
      embeddedIds.length = 0
      assert.throws(
        () => loadListings(memDb, { listingsDir: throwDir, embedFn }),
        /simulated commit failure/
      )
      await new Promise((resolve) => setImmediate(resolve))
      assert.equal(embeddedIds.length, 0, 'failed transaction must schedule 0 embedFn calls')
      assert.equal(
        memDb.prepare("SELECT COUNT(*) AS c FROM services WHERE url = 'https://excl-d.example.test/v1'").get().c,
        0,
        'failed transaction must roll back inserted row'
      )
    } finally {
      memDb.close()
    }
  })

  it('honors provider_deleted tombstones, preserves domain_verified=1 fields + provider, and prunes stale curated tags/edges without touching janitor rows', () => {
    const testDb = createRichTestDb()
    const tempManifests = makeTempDir('402index-curated-copy-')
    // Use an isolated self-contained 4-manifest subset so removing dune.yaml tests
    // stale-manifest reconciliation without breaking cross-manifest Wave 2A/2B/2C targets.
    const subsetFiles = ['exa.yaml', 'parallel.yaml', 'brave-search.yaml', 'dune.yaml']
    const subsetSlugs = new Set(subsetFiles.map(f => f.replace(/\.ya?ml$/, '')))
    for (const f of subsetFiles) {
      let raw = readFileSync(join(CURATED_MANIFESTS_DIR, f), 'utf8')
      raw = raw.replace(/\n\s*- target:\s*([a-z0-9-]+)[\s\S]*?(?=\n\s*- target:|\n[a-z_]+:|$)/g, (block, target) => (
        subsetSlugs.has(target) ? block : ''
      ))
      writeFileSync(join(tempManifests, f), raw, 'utf8')
    }

    try {
      // Initial sync
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: tempManifests })
      assert.equal(r1.synced, 4)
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
      assert.equal(r2.synced, 2) // 4 - 1 removed (dune) - 1 tombstoned (parallel)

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
    const expectedCount = loadCuratedManifests(CURATED_MANIFESTS_DIR).length
    const synced = loadCuratedListings(db)
    assert.equal(synced.error, undefined)
    assert.equal(synced.synced, expectedCount)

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

  it('validates, syncs, and skips claim-check for a curated manifest with resale_tier: zero_cogs_public and probe_status: unprobeable', async () => {
    const testDb = createRichTestDb()
    const dir = makeTempDir('402index-curated-zero-cogs-')
    writeFileSync(join(dir, 'sec-edgar-public.yaml'), [
      'slug: sec-edgar-public',
      'name: "SEC EDGAR Public Filings"',
      'provider: "SEC EDGAR"',
      'url: "https://data.sec.gov/api/xbrl/companyfacts/{cik}.json"',
      'protocol: L402',
      'http_method: GET',
      'supply_tier: tier1_curated',
      'resale_tier: zero_cogs_public',
      'probe_status: unprobeable',
      'price_usd: 0.02',
      'capabilities:',
      '  - financial-filings',
    ].join('\n'), 'utf8')

    try {
      const manifests = loadCuratedManifests(dir)
      assert.equal(manifests.length, 1)
      assert.equal(manifests[0].resale_tier, 'zero_cogs_public')
      assert.equal(manifests[0].probe_status, 'unprobeable')

      const syncRes = syncCuratedManifests({ database: testDb, manifestsDir: dir })
      assert.equal(syncRes.synced, 1)

      const serviceId = syncRes.servicesBySlug['sec-edgar-public']
      assert.ok(serviceId)
      const row = testDb.prepare('SELECT supply_tier, resale_tier, probe_status, price_usd FROM services WHERE id = ?').get(serviceId)
      assert.equal(row.supply_tier, 'tier1_curated')
      assert.equal(row.resale_tier, 'zero_cogs_public')
      assert.equal(row.probe_status, 'unprobeable')
      assert.equal(row.price_usd, 0.02)

      let verifyCalls = 0
      const verifyFn = async () => {
        verifyCalls += 1
        return { pass_score: 1, error: null }
      }
      const top10Res = await syncCuratedTop10({
        database: testDb,
        manifestsDir: dir,
        runClaimCheck: true,
        verifyFn,
        perHostDelayMs: 0,
      })
      assert.equal(top10Res.claimChecks.ran, true)
      assert.equal(top10Res.claimChecks.checked, 0)
      assert.equal(top10Res.claimChecks.skippedUnprobeable, 1)
      assert.equal(verifyCalls, 0)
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
      const tempLoaded = loadCuratedManifests(tempManifests)
      const expectedTotal = tempLoaded.length
      const expectedUnprobeable = tempLoaded.filter(m => m.probe_status === 'unprobeable').length
      const expectedChecked = expectedTotal - expectedUnprobeable
      const probedUrls = []
      const res = await syncCuratedTop10({
        database: testDb,
        manifestsDir: tempManifests,
        runClaimCheck: true,
        perHostDelayMs: 0,
        resolveFn: async () => [{ address: '93.184.216.34', family: 4 }],
        probeFn: async (targetUrl, opts) => {
          probedUrls.push(targetUrl)
          if (opts.service.protocol === 'L402') {
            const sats = opts.service.price_sats != null ? opts.service.price_sats : 100
            return {
              httpStatus: 402,
              wwwAuthenticate: makeL402ChallengeHeader(sats),
            }
          }
          if (opts.service.protocol === 'MPP') {
            const amountAtomic = opts.service.price_usd != null
              ? String(Math.round(opts.service.price_usd * 1e6))
              : '10000'
            return {
              httpStatus: 402,
              wwwAuthenticate: makeMppChallengeHeader(new URL(targetUrl).hostname, amountAtomic),
              idempotencyKeySent: opts.method === 'POST',
            }
          }
          const amountMicroUsdc = opts.service.price_usd != null
            ? String(Math.round(opts.service.price_usd * 1e6))
            : '20000'
          return {
            httpStatus: 402,
            paymentRequired: makeX402ChallengeHeader(amountMicroUsdc),
          }
        },
      })

      assert.equal(res.synced, expectedTotal)
      assert.equal(res.claimChecks.ran, true)
      assert.equal(res.claimChecks.checked, expectedChecked)
      assert.equal(res.claimChecks.passed, expectedChecked)
      assert.equal(res.claimChecks.failed, 0)
      assert.equal(res.claimChecks.skippedUnprobeable, expectedUnprobeable)
      assert.equal(probedUrls.length, expectedChecked)
      assert.ok(!probedUrls.includes('https://api.dune.com/api/v1/sql/execute'))

      const exaVerif = getVerification(testDb, res.servicesBySlug.exa)
      assert.ok(exaVerif)
      assert.equal(exaVerif.error, null)
      assert.ok(exaVerif.pass_score > 0)

      const fdVerif = getVerification(testDb, res.servicesBySlug['financial-datasets'])
      assert.ok(fdVerif)
      assert.equal(fdVerif.error, null)
      assert.equal(fdVerif.pass_score, 1)

      const tavilyVerif = getVerification(testDb, res.servicesBySlug['tavily-search'])
      assert.ok(tavilyVerif)
      assert.equal(tavilyVerif.error, null)
      assert.equal(tavilyVerif.pass_score, 1)

      const serperVerif = getVerification(testDb, res.servicesBySlug['serper-mpp-search'])
      assert.ok(serperVerif)
      assert.equal(serperVerif.error, null)
      assert.equal(serperVerif.pass_score, 1)

      const openaiVerif = getVerification(testDb, res.servicesBySlug['openai-mpp-chat'])
      assert.ok(openaiVerif)
      assert.equal(openaiVerif.error, null)
      assert.equal(openaiVerif.pass_score, 1)

      // Wave 2D L402 fixed-sats and metered/variable verification checks
      for (const l402Slug of ['mycelia-btc-usd', 'satspipe-fear-greed', 'sats4ai-music', 'bitrovas-psbtcheck', 'satsdns-ddns', 'sats4ai-text', 'sats4ai-video', 'sms4sats-order', 'certvera-timestamp']) {
        const l402Verif = getVerification(testDb, res.servicesBySlug[l402Slug])
        assert.ok(l402Verif, `Expected verification record for Wave 2D L402 slug ${l402Slug}`)
        assert.equal(l402Verif.error, null)
        assert.equal(l402Verif.pass_score, 1, `Expected pass_score === 1 for Wave 2D L402 slug ${l402Slug}`)
      }

      // Unprobeable dune & dune-execution-csv have no verification written and were not counted as failed
      assert.equal(getVerification(testDb, res.servicesBySlug.dune), null)
      assert.equal(getVerification(testDb, res.servicesBySlug['dune-execution-csv']), null)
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

  it('interleaves probeable endpoints round-robin by hostname, enforces perHostDelayMs spacing, and aborts immediately mid-wait', async () => {
    const testDb = createRichTestDb()
    const dir = makeTempDir('402index-round-robin-')
    const writeEp = (slug, host, path) => {
      writeFileSync(join(dir, `${slug}.yaml`), [
        `slug: ${slug}`,
        `name: "${slug}"`,
        `provider: "${host}"`,
        `url: "https://${host}${path}"`,
        'protocol: x402',
        'http_method: GET',
        'supply_tier: tier1_curated',
        'resale_tier: open_x402',
        'probe_status: probeable',
        'capabilities:',
        '  - finance-pricing',
      ].join('\n'), 'utf8')
    }

    // Alphabetically clustered on alpha-1..3, beta-1..3, gamma-1
    writeEp('alpha-1', 'alpha.example.com', '/v1/a1')
    writeEp('alpha-2', 'alpha.example.com', '/v1/a2')
    writeEp('alpha-3', 'alpha.example.com', '/v1/a3')
    writeEp('beta-1', 'beta.example.com', '/v1/b1')
    writeEp('beta-2', 'beta.example.com', '/v1/b2')
    writeEp('beta-3', 'beta.example.com', '/v1/b3')
    writeEp('gamma-1', 'gamma.example.com', '/v1/g1')

    const makePassResult = (service) => ({
      service_id: service.id,
      checked_at: new Date().toISOString(),
      claims: {},
      checks: [{ name: 'method_check', status: 'pass' }],
      pass_score: 1,
      evidence_hash: 'rr-hash',
      error: null,
    })

    try {
      // 1. Round-robin ordering with perHostDelayMs: 0
      const probedHosts = []
      const res1 = await syncCuratedTop10({
        database: testDb,
        manifestsDir: dir,
        runClaimCheck: true,
        perHostDelayMs: 0,
        verifyFn: async (service) => {
          probedHosts.push(service.hostname)
          return makePassResult(service)
        },
      })
      assert.equal(res1.claimChecks.checked, 7)
      assert.equal(probedHosts.length, 7)
      // Round-robin: alpha, beta, gamma, alpha, beta, alpha, beta -> zero consecutive same-host probes
      for (let i = 1; i < probedHosts.length; i++) {
        assert.notEqual(
          probedHosts[i],
          probedHosts[i - 1],
          `Expected round-robin interleaving without back-to-back probes to ${probedHosts[i]}: ${probedHosts.join(', ')}`
        )
      }

      // 2. Per-host minimum delay enforcement (only 2 endpoints on same host)
      const sameHostDir = makeTempDir('402index-perhost-delay-')
      writeFileSync(join(sameHostDir, 'single-a.yaml'), [
        'slug: single-a', 'name: A', 'provider: Paced', 'url: "https://paced.example.com/v1/one"',
        'protocol: x402', 'http_method: GET', 'supply_tier: tier1_curated', 'resale_tier: open_x402',
        'probe_status: probeable', 'capabilities:', '  - finance-pricing',
      ].join('\n'), 'utf8')
      writeFileSync(join(sameHostDir, 'single-b.yaml'), [
        'slug: single-b', 'name: B', 'provider: Paced', 'url: "https://paced.example.com/v1/two"',
        'protocol: x402', 'http_method: GET', 'supply_tier: tier1_curated', 'resale_tier: open_x402',
        'probe_status: probeable', 'capabilities:', '  - finance-pricing',
      ].join('\n'), 'utf8')

      const timestamps = []
      const res2 = await syncCuratedTop10({
        database: testDb,
        manifestsDir: sameHostDir,
        runClaimCheck: true,
        perHostDelayMs: 80,
        verifyFn: async (service) => {
          timestamps.push(Date.now())
          return makePassResult(service)
        },
      })
      assert.equal(res2.claimChecks.checked, 2)
      assert.equal(timestamps.length, 2)
      assert.ok(
        timestamps[1] - timestamps[0] >= 70,
        `Expected >= 70ms per-host spacing (perHostDelayMs=80), got ${timestamps[1] - timestamps[0]}ms`
      )

      // 3. Abort during per-host wait resolves immediately without waiting full delay
      const controller = new AbortController()
      const startAbort = Date.now()
      const abortPromise = syncCuratedTop10({
        database: testDb,
        manifestsDir: sameHostDir,
        runClaimCheck: true,
        perHostDelayMs: 10_000,
        signal: controller.signal,
        verifyFn: async (service) => {
          setTimeout(() => controller.abort(new Error('test abort')), 20)
          return makePassResult(service)
        },
      })
      const res3 = await abortPromise
      const elapsedAbort = Date.now() - startAbort
      assert.equal(res3.claimChecks.aborted, true)
      assert.equal(res3.claimChecks.checked, 1)
      assert.ok(elapsedAbort < 1000, `Expected immediate abort during per-host wait, took ${elapsedAbort}ms`)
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
      const bySlug = synced.servicesBySlug
      const exaId = bySlug.exa
      const parallelId = bySlug.parallel
      const braveId = bySlug['brave-search']
      const tavilyId = bySlug['tavily-search']
      const blockrunSearchId = bySlug['blockrun-search']
      const firecrawlId = bySlug.firecrawl
      const apifyId = bySlug.apify
      const fdId = bySlug['financial-datasets']
      const massive10kId = bySlug['massive-10k-sections']
      const massive8kId = bySlug['massive-8k-disclosures']
      const cgSimpleId = bySlug['coingecko-simple-price']
      const brLlamaId = bySlug['blockrun-defillama-prices']
      const birdeyePriceId = bySlug['birdeye-price']
      const alchemyRpcId = bySlug['alchemy-rpc-base']
      const quicknodeRpcId = bySlug['quicknode-rpc-base']
      const zerionId = bySlug['zerion-portfolio']
      const alchemyPortfolioId = bySlug['alchemy-portfolio']
      const neynarSearchId = bySlug['neynar-cast-search']
      const heuristElfaId = bySlug['heurist-elfa']
      const messariNewsId = bySlug['messari-news-feed']
      // Wave 2B Tempo MPP endpoints & cross-rail counterparts
      const openaiChatId = bySlug['openai-mpp-chat']
      const anthropicId = bySlug['anthropic-mpp']
      const openrouterId = bySlug['openrouter-mpp']
      const blockrunChatId = bySlug['blockrun-chat']
      const falFluxId = bySlug['fal-mpp-flux']
      const openaiImagesId = bySlug['openai-mpp-images']
      const blockrunImagesId = bySlug['blockrun-images']
      const serperSearchId = bySlug['serper-mpp-search']
      const browserbaseId = bySlug.browserbase
      const kernelId = bySlug['kernel-browsers']
      const alchemyMppRpcId = bySlug['alchemy-mpp-rpc']
      const quicknodeMppId = bySlug['quicknode-mpp']
      const pinataMppPinId = bySlug['pinata-mpp-pin']
      const pinataPinPublicId = bySlug['pinata-pin-public']
      // Wave 2C Locus MPP endpoints
      const openweatherCurrentId = bySlug['openweather-current']
      const virustotalDomainId = bySlug['virustotal-domain']
      const builtwithDomainId = bySlug['builtwith-domain']
      const mathpixOcrId = bySlug['mathpix-ocr']
      const diffbotNlId = bySlug['diffbot-nl-analyze']
      const deepgramAnalyzeId = bySlug['deepgram-analyze']
      const deepgramSpeakId = bySlug['deepgram-speak']
      const telnyxId = bySlug.telnyx
      const judge0Id = bySlug['judge0-execute-code']
      const perplexityChatId = bySlug['perplexity-chat']
      const wolframId = bySlug['wolframalpha-short-answer']
      const avIncomeId = bySlug['alphavantage-income-statement']
      // Wave 3A native 1P GREEN endpoints
      const braveLlmContextId = bySlug['brave-llm-context']
      const firecrawlX402SearchId = bySlug['firecrawl-x402-search']
      const exaX402Id = bySlug['exa-x402']
      const fdEarningsId = bySlug['financial-datasets-earnings']
      const coinmarketcapQuotesId = bySlug['coinmarketcap-quotes']
      const alliumPricesId = bySlug['allium-prices']
      const aisaPolymarketOiId = bySlug['aisa-polymarket-oi']
      const takoAnswerId = bySlug['tako-answer']
      const dripstackStockPicksId = bySlug['dripstack-stock-picks']
      const outsideEntropyId = bySlug['outside-hardware-entropy']
      const hunterVerifierId = bySlug['hunter-email-verifier']
      const zerobounceId = bySlug['zerobounce-validate']
      const millionverifierId = bySlug['millionverifier-email']
      const screenshotoneId = bySlug['screenshotone-take']
      const mistralChatId = bySlug['mistral-chat']
      const replicateRunId = bySlug['replicate-run']
      const stabilityCoreId = bySlug['stability-ai-core']
      const grokXSearchId = bySlug['grok-x-search']
      const heygenVideosId = bySlug['heygen-mpp-videos']
      const sunoMusicId = bySlug['suno-generate-music']
      const assemblyaiId = bySlug['assemblyai-mpp-transcribe']
      const elevenlabsTtsId = bySlug['elevenlabs-mpp-tts']
      const deeplTranslateId = bySlug['deepl-translate']
      const heuristFundingId = bySlug['heurist-funding']
      // Wave 2D native L402 Lightning endpoints
      const sats4aiTextId = bySlug['sats4ai-text']
      const sats4aiImageId = bySlug['sats4ai-image']
      const sats4aiVideoId = bySlug['sats4ai-video']
      const sats4aiMusicId = bySlug['sats4ai-music']
      const sats4aiTtsId = bySlug['sats4ai-tts']
      const sats4aiTranscribeId = bySlug['sats4ai-transcribe']
      const sats4aiTranslateId = bySlug['sats4ai-translate']
      const myceliaBtcUsdId = bySlug['mycelia-btc-usd']
      const myceliaGasEthId = bySlug['mycelia-gas-eth']
      const satspipeFundingId = bySlug['satspipe-funding-rates']
      const bitrovasPsbtId = bySlug['bitrovas-psbtcheck']
      const bitrovasMarkdownId = bySlug['bitrovas-markdown']
      const satsentryUtxoId = bySlug['satsentry-utxo-hygiene']
      const verdictAnswerGateId = bySlug['verdict-answer-gate']
      const sms4satsId = bySlug['sms4sats-order']
      const satsdnsId = bySlug['satsdns-ddns']
      const raikiriFeeId = bySlug['raikiri-btc-fee']
      const satringAnalyticsId = bySlug['satring-analytics']
      const leExtractId = bySlug['lightning-enable-extract']
      const certveraId = bySlug['certvera-timestamp']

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
      assert.equal(byQ.candidates.length, 9, 'Expected all 9 Financial Datasets financial-filings x402 endpoints')
      assert.ok(byQ.candidates.some(c => c.id === fdId))
      for (const c of byQ.candidates) {
        assert.equal(c.protocol, 'x402')
        assert.equal(new URL(c.url).hostname, 'api.financialdatasets.ai')
        assert.equal(c.provider, 'Financial Datasets')
      }

      // maxPriceUsd: 0.01 returns Massive's $0.01 financial-filings endpoints and excludes $0.02 Financial Datasets
      const pennyFilings = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'financial-filings',
        protocol: 'x402',
        maxPriceUsd: 0.01,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(pennyFilings.source, 'graph')
      assert.equal(pennyFilings.candidates.length, 2)
      assert.ok(pennyFilings.candidates.some(c => c.id === massive10kId))
      assert.ok(pennyFilings.candidates.some(c => c.id === massive8kId))

      const tooCheap = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        capability: 'financial-filings',
        protocol: 'x402',
        maxPriceUsd: 0.005,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(tooCheap.source, 'graph')
      assert.equal(tooCheap.candidates.length, 0)

      // Verify Wave 2A native x402 discovery across core capabilities
      for (const cap of ['onchain-data', 'finance-pricing', 'social-news', 'prediction-markets', 'ai-inference', 'media-gen', 'utilities']) {
        const capDisc = await discoverServicesV2({
          graphStore: store,
          db: testDb,
          capability: cap,
          protocol: 'x402',
          env: { GRAPH_SEARCH_ENABLED: 'true' },
        })
        assert.equal(capDisc.source, 'graph')
        assert.ok(capDisc.candidates.length >= 1, `Expected >= 1 x402 candidate for ${cap}`)
      }

      // Verify Wave 2B Tempo MPP discovery filters: q, protocol='MPP', capability, maxPriceUsd, OPTIONAL MATCH host join
      const serperDisc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'serper',
        protocol: 'MPP',
        capability: 'web-search',
        maxPriceUsd: 0.005,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(serperDisc.source, 'graph')
      assert.ok(serperDisc.candidates.some(c => c.id === serperSearchId), 'Serper MPP Search must match discoverServicesV2 filters')
      for (const c of serperDisc.candidates) {
        assert.equal(c.protocol, 'MPP')
        assert.equal(new URL(c.url).hostname, 'serper.mpp.tempo.xyz')
        assert.equal(c.provider, 'Serper')
      }

      for (const cap of ['ai-inference', 'media-gen', 'voice-speech', 'cloud-browser', 'onchain-data', 'utilities', 'agent-email', 'enrichment']) {
        const mppDisc = await discoverServicesV2({
          graphStore: store,
          db: testDb,
          capability: cap,
          protocol: 'MPP',
          env: { GRAPH_SEARCH_ENABLED: 'true' },
        })
        assert.equal(mppDisc.source, 'graph')
        assert.ok(mppDisc.candidates.length >= 1, `Expected >= 1 MPP candidate for ${cap}`)
      }

      // Verify Wave 2C Locus MPP discovery filters (q, protocol='MPP', capability, maxPriceUsd, OPTIONAL MATCH host join)
      const weatherDisc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'openweather',
        protocol: 'MPP',
        capability: 'weather-geo',
        maxPriceUsd: 0.01,
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(weatherDisc.source, 'graph')
      assert.ok(weatherDisc.candidates.some(c => c.id === openweatherCurrentId), 'OpenWeather Current must match discoverServicesV2 filters')
      for (const c of weatherDisc.candidates) {
        assert.equal(c.protocol, 'MPP')
        assert.equal(new URL(c.url).hostname, 'openweather.mpp.paywithlocus.com')
        assert.equal(c.provider, 'OpenWeather')
      }

      for (const cap of ['weather-geo', 'doc-parse', 'text-nlp', 'domain-intel', 'code-sandbox', 'fact-verification']) {
        const w2cDisc = await discoverServicesV2({
          graphStore: store,
          db: testDb,
          capability: cap,
          protocol: 'MPP',
          env: { GRAPH_SEARCH_ENABLED: 'true' },
        })
        assert.equal(w2cDisc.source, 'graph')
        assert.ok(w2cDisc.candidates.length >= 1, `Expected >= 1 Wave 2C MPP candidate for newly populated capability ${cap}`)
      }

      // Verify Wave 2D real :memory: SQLite queryServices() filters (q=llm402, category=video, protocol=L402, payment_asset=BTC)
      const sqlLlm402 = queryServices(testDb, { q: 'llm402', health: 'healthy', verified: 'true' })
      assert.ok(sqlLlm402.services.some(s => s.id === sats4aiTextId), 'queryServices(q=llm402) must return healthy curated L402 LLM listing sats4ai-text')
      for (const s of sqlLlm402.services) {
        assert.equal(s.protocol, 'L402')
        assert.equal(s.health_status, 'healthy')
      }

      const sqlL402Video = queryServices(testDb, { protocol: 'l402', verified: 'true', category: 'video' })
      assert.ok(sqlL402Video.services.some(s => s.id === sats4aiVideoId), 'queryServices(protocol=l402&verified=true&category=video) must return sats4ai-video')

      const sqlL402Healthy = queryServices(testDb, { protocol: 'L402', health: 'healthy', verified: 'true', rawLimit: 100 })
      assert.ok(sqlL402Healthy.total >= 25, `Expected >= 25 healthy verified L402 listings, got ${sqlL402Healthy.total}`)

      const sqlBtc = queryServices(testDb, { payment_asset: 'BTC', rawLimit: 100 })
      assert.equal(sqlBtc.total, sqlL402Healthy.total, 'All Wave 2D curated L402 listings must use payment_asset=BTC')

      // Verify Wave 2D real :memory: LadybugDB discovery filters (q=llm402, protocol=L402, OPTIONAL MATCH host join, capabilities)
      const l402LlmDisc = await discoverServicesV2({
        graphStore: store,
        db: testDb,
        q: 'llm402',
        protocol: 'L402',
        env: { GRAPH_SEARCH_ENABLED: 'true' },
      })
      assert.equal(l402LlmDisc.source, 'graph')
      assert.ok(l402LlmDisc.candidates.some(c => c.id === sats4aiTextId), 'discoverServicesV2(q=llm402, protocol=L402) must return sats4ai-text')
      for (const c of l402LlmDisc.candidates) {
        assert.equal(c.protocol, 'L402')
        assert.equal(new URL(c.url).hostname, 'sats4ai.com')
        assert.equal(c.provider, 'Sats4AI')
      }

      for (const cap of [
        'ai-inference',
        'media-gen',
        'voice-speech',
        'text-nlp',
        'finance-pricing',
        'onchain-data',
        'token-security',
        'doc-parse',
        'ai-security',
        'sms-phone',
        'domain-intel',
        'protocol-tooling',
        'web-scraping',
        'utilities',
      ]) {
        const l402CapDisc = await discoverServicesV2({
          graphStore: store,
          db: testDb,
          capability: cap,
          protocol: 'L402',
          env: { GRAPH_SEARCH_ENABLED: 'true' },
        })
        assert.equal(l402CapDisc.source, 'graph')
        assert.ok(l402CapDisc.candidates.length >= 1, `Expected >= 1 Wave 2D L402 candidate for capability ${cap}`)
      }

      // 2. Test both graph mode and sqlite-fallback mode for capability-scoped, priority-ordered fallbacks
      for (const mode of ['graph', 'sqlite-fallback']) {
        const graphArg = mode === 'graph' ? store : null
        const envArg = mode === 'graph' ? { GRAPH_SEARCH_ENABLED: 'true' } : { GRAPH_SEARCH_ENABLED: 'false' }

        const webSearch = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'web-search',
          limit: 50,
          env: envArg,
        })
        assert.equal(webSearch.source, mode)
        const exaRoute = webSearch.routes.find(r => r.id === exaId)
        assert.ok(exaRoute, `[${mode}] Exa must appear in web-search routes`)
        assert.ok(exaRoute.fallbacks.length >= 4, `[${mode}] Exa must have Wave 1 + Wave 2A web-search fallbacks`)
        // Wave 1 priority slots preserved: Parallel (10) -> Brave (20) -> Tavily (30) -> BlockRun (40) -> Serper (50)
        // In graph mode, dual-rail exa-x402 shares https://api.exa.ai/search and adds a derived exact_url (prio 10) sibling.
        const exaCuratedFallbacks = exaRoute.fallbacks.filter(f => f.fallback_source === 'curated')
        if (mode === 'graph') {
          const exaExact = exaRoute.fallbacks.find(f => f.id === exaX402Id)
          assert.ok(exaExact, '[graph] Dual-rail exa-x402 must appear as exact_url fallback for Exa MPP')
          assert.equal(exaExact.fallback_source, 'exact_url')
          assert.equal(exaExact.priority, 10)
        }
        assert.equal(exaCuratedFallbacks[0].id, parallelId, `[${mode}] Parallel (prio 10) must sort first among curated fallbacks`)
        assert.equal(exaCuratedFallbacks[0].priority, 10)
        assert.equal(exaCuratedFallbacks[1].id, braveId, `[${mode}] Brave (prio 20) must sort second among curated fallbacks`)
        assert.equal(exaCuratedFallbacks[1].priority, 20)
        assert.equal(exaCuratedFallbacks[2].id, tavilyId, `[${mode}] Tavily (prio 30) must sort third among curated fallbacks`)
        assert.equal(exaCuratedFallbacks[2].priority, 30)
        assert.equal(exaCuratedFallbacks[3].id, blockrunSearchId, `[${mode}] BlockRun Search (prio 40) must sort fourth among curated fallbacks`)
        assert.equal(exaCuratedFallbacks[3].priority, 40)
        if (mode === 'sqlite-fallback') {
          assert.equal(exaCuratedFallbacks[4]?.id, serperSearchId, `[${mode}] Serper MPP (prio 50) must sort fifth without displacing Wave 1/2A slots`)
          assert.equal(exaCuratedFallbacks[4]?.priority, 50)
        } else {
          const exaAllFallbacks = await getServiceFallbacks({
            graphStore: graphArg,
            db: testDb,
            serviceId: exaId,
            limit: 50,
            env: envArg,
          })
          const serperFb = exaAllFallbacks.fallbacks.find(f => f.id === serperSearchId)
          assert.equal(serperFb?.priority, 50, '[graph] Serper MPP (prio 50) must remain a curated fallback on Exa')
        }
        const serperRoute = webSearch.routes.find(r => r.id === serperSearchId)
        assert.ok(serperRoute, `[${mode}] Serper MPP must appear in web-search routes`)
        assert.ok(serperRoute.fallbacks.some(f => f.id === exaId), `[${mode}] Serper MPP must fall back to Exa`)
        assert.ok(serperRoute.fallbacks.some(f => f.id === tavilyId), `[${mode}] Serper MPP must have cross-rail fallback to Tavily x402`)
        // Unrelated 'data-api' edge (even with priority 1!) MUST NOT bleed into 'web-search'
        assert.ok(
          !exaRoute.fallbacks.some(f => f.id === fdId),
          `[${mode}] Unrelated data-api fallback edge must not bleed into web-search routes`
        )

        const webScraping = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'web-scraping',
          limit: 50,
          env: envArg,
        })
        assert.equal(webScraping.source, mode)
        const fcRoute = webScraping.routes.find(r => r.id === firecrawlId)
        const apifyRoute = webScraping.routes.find(r => r.id === apifyId)
        assert.ok(fcRoute, `[${mode}] Firecrawl must appear in web-scraping routes`)
        assert.ok(apifyRoute, `[${mode}] Apify must appear in web-scraping routes`)
        assert.equal(fcRoute.fallbacks[0]?.id, apifyId, `[${mode}] Firecrawl primary fallback must be Apify`)
        assert.equal(apifyRoute.fallbacks[0]?.id, firecrawlId, `[${mode}] Apify primary fallback must be Firecrawl`)

        const filings = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'financial-filings',
          limit: 50,
          env: envArg,
        })
        assert.equal(filings.source, mode)
        const fdRoute = filings.routes.find(r => r.id === fdId)
        assert.ok(fdRoute, `[${mode}] Financial Datasets must appear in financial-filings routes`)
        assert.equal(fdRoute.fallbacks[0]?.id, massive10kId, `[${mode}] Massive 10-K must be prio 10 fallback for Financial Datasets`)
        assert.equal(fdRoute.fallbacks[1]?.id, massive8kId, `[${mode}] Massive 8-K must be prio 20 fallback for Financial Datasets`)

        const pricing = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'finance-pricing',
          limit: 50,
          env: envArg,
        })
        assert.equal(pricing.source, mode)
        const cgRoute = pricing.routes.find(r => r.id === cgSimpleId)
        assert.ok(cgRoute, `[${mode}] CoinGecko Simple Price must appear in finance-pricing routes`)
        assert.equal(cgRoute.fallbacks[0]?.id, brLlamaId, `[${mode}] BlockRun DeFiLlama must be prio 10 fallback for CoinGecko`)
        assert.equal(cgRoute.fallbacks[1]?.id, birdeyePriceId, `[${mode}] Birdeye Price must be prio 20 fallback for CoinGecko`)

        const onchain = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'onchain-data',
          limit: 50,
          env: envArg,
        })
        assert.equal(onchain.source, mode)
        const alchemyRpcRoute = onchain.routes.find(r => r.id === alchemyRpcId)
        const alchemyMppRoute = onchain.routes.find(r => r.id === alchemyMppRpcId)
        const zerionRoute = onchain.routes.find(r => r.id === zerionId)
        assert.equal(alchemyRpcRoute?.fallbacks[0]?.id, quicknodeRpcId, `[${mode}] QuickNode must be prio 10 fallback for Alchemy RPC`)
        assert.equal(alchemyRpcRoute?.fallbacks[1]?.id, alchemyMppRpcId, `[${mode}] Alchemy MPP must be prio 20 cross-rail fallback for Alchemy x402 RPC`)
        assert.ok(alchemyMppRoute?.fallbacks.some(f => f.id === quicknodeMppId), `[${mode}] Alchemy MPP RPC must fall back to QuickNode MPP`)
        assert.ok(alchemyMppRoute?.fallbacks.some(f => f.id === alchemyRpcId), `[${mode}] Alchemy MPP RPC must have cross-rail fallback to Alchemy x402 RPC`)
        assert.equal(zerionRoute?.fallbacks[0]?.id, alchemyPortfolioId, `[${mode}] Alchemy Portfolio must be prio 10 fallback for Zerion`)

        const aiInference = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'ai-inference',
          limit: 50,
          env: envArg,
        })
        assert.equal(aiInference.source, mode)
        const openaiChatRoute = aiInference.routes.find(r => r.id === openaiChatId)
        const blockrunChatRoute = aiInference.routes.find(r => r.id === blockrunChatId)
        assert.ok(openaiChatRoute, `[${mode}] OpenAI MPP Chat must appear in ai-inference routes`)
        assert.equal(openaiChatRoute.fallbacks[0]?.id, anthropicId, `[${mode}] Anthropic MPP must be prio 10 fallback for OpenAI MPP Chat`)
        assert.equal(openaiChatRoute.fallbacks[1]?.id, openrouterId, `[${mode}] OpenRouter MPP must be prio 20 fallback for OpenAI MPP Chat`)
        assert.equal(openaiChatRoute.fallbacks[2]?.id, blockrunChatId, `[${mode}] BlockRun x402 Chat must be prio 30 cross-rail fallback for OpenAI MPP Chat`)
        assert.equal(blockrunChatRoute?.fallbacks[0]?.id, openaiChatId, `[${mode}] OpenAI MPP Chat must be prio 10 cross-rail fallback for BlockRun x402 Chat`)

        const mediaGen = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'media-gen',
          limit: 50,
          env: envArg,
        })
        assert.equal(mediaGen.source, mode)
        const falFluxRoute = mediaGen.routes.find(r => r.id === falFluxId)
        const blockrunImagesRoute = mediaGen.routes.find(r => r.id === blockrunImagesId)
        assert.ok(falFluxRoute?.fallbacks.some(f => f.id === openaiImagesId), `[${mode}] fal.ai FLUX must fall back to OpenAI MPP Images`)
        assert.ok(falFluxRoute?.fallbacks.some(f => f.id === blockrunImagesId), `[${mode}] fal.ai FLUX must have cross-rail fallback to BlockRun x402 Images`)
        assert.equal(blockrunImagesRoute?.fallbacks[0]?.id, falFluxId, `[${mode}] fal.ai FLUX must be prio 10 cross-rail fallback for BlockRun x402 Images`)

        const cloudBrowser = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'cloud-browser',
          env: envArg,
        })
        assert.equal(cloudBrowser.source, mode)
        const bbRoute = cloudBrowser.routes.find(r => r.id === browserbaseId)
        const kernelRoute = cloudBrowser.routes.find(r => r.id === kernelId)
        assert.equal(bbRoute?.fallbacks[0]?.id, kernelId, `[${mode}] Browserbase must fall back to KERNEL`)
        assert.equal(kernelRoute?.fallbacks[0]?.id, browserbaseId, `[${mode}] KERNEL must fall back to Browserbase`)

        const utilities = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'utilities',
          env: envArg,
        })
        assert.equal(utilities.source, mode)
        const pinataPubRoute = utilities.routes.find(r => r.id === pinataPinPublicId)
        const pinataMppRoute = utilities.routes.find(r => r.id === pinataMppPinId)
        assert.equal(pinataPubRoute?.fallbacks[0]?.id, pinataMppPinId, `[${mode}] Pinata x402 must have cross-rail fallback to Pinata MPP`)
        assert.ok(pinataMppRoute?.fallbacks.some(f => f.id === pinataPinPublicId), `[${mode}] Pinata MPP must have cross-rail fallback to Pinata x402`)

        const social = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'social-news',
          limit: 50,
          env: envArg,
        })
        assert.equal(social.source, mode)
        const neynarRoute = social.routes.find(r => r.id === neynarSearchId)
        assert.equal(neynarRoute?.fallbacks[0]?.id, heuristElfaId, `[${mode}] Heurist Elfa must be prio 10 fallback for Neynar Search`)
        assert.equal(neynarRoute?.fallbacks[1]?.id, messariNewsId, `[${mode}] Messari News must be prio 20 fallback for Neynar Search`)
        assert.ok(neynarRoute?.fallbacks.some(f => f.id === grokXSearchId), `[${mode}] Grok X Search must be cross-rail fallback for Neynar Search`)

        // Wave 3A native 1P GREEN routes & cross-rail FALLBACK_FOR chains
        assert.ok(pricing.routes.some(r => r.id === coinmarketcapQuotesId), `[${mode}] CoinMarketCap Quotes must appear in finance-pricing routes`)
        assert.ok(pricing.routes.some(r => r.id === alliumPricesId), `[${mode}] Allium Prices must appear in finance-pricing routes`)
        const cgAllFallbacks = await getServiceFallbacks({
          graphStore: graphArg,
          db: testDb,
          serviceId: cgSimpleId,
          limit: 50,
          env: envArg,
        })
        assert.ok(cgAllFallbacks.fallbacks.some(f => f.id === coinmarketcapQuotesId), `[${mode}] CoinMarketCap Quotes must be fallback for CoinGecko x402`)
        assert.ok(cgAllFallbacks.fallbacks.some(f => f.id === alliumPricesId), `[${mode}] Allium Prices must be cross-rail fallback for CoinGecko x402`)

        assert.ok(filings.routes.some(r => r.id === fdEarningsId), `[${mode}] Financial Datasets Earnings must appear in financial-filings routes`)
        assert.ok(filings.routes.some(r => r.id === dripstackStockPicksId), `[${mode}] DripStack Stock Picks must appear in financial-filings routes`)
        assert.ok(fdRoute.fallbacks.some(f => f.id === avIncomeId), `[${mode}] Alpha Vantage Income Statement must be cross-rail fallback for Financial Datasets`)

        const tavilyRoute = webSearch.routes.find(r => r.id === tavilyId)
        assert.ok(webSearch.routes.some(r => r.id === exaX402Id), `[${mode}] Exa x402 must appear in web-search routes`)
        assert.ok(tavilyRoute?.fallbacks.some(f => f.id === firecrawlX402SearchId), `[${mode}] Firecrawl x402 Search must be fallback for Tavily x402`)

        assert.ok(bbRoute?.fallbacks.some(f => f.id === screenshotoneId), `[${mode}] ScreenshotOne must be fallback for Browserbase`)
        assert.ok(openaiChatRoute?.fallbacks.some(f => f.id === mistralChatId), `[${mode}] Mistral Chat must be fallback for OpenAI MPP Chat`)
        assert.ok(blockrunImagesRoute?.fallbacks.some(f => f.id === replicateRunId), `[${mode}] Replicate must be cross-rail fallback for BlockRun Images`)
        assert.ok(blockrunImagesRoute?.fallbacks.some(f => f.id === stabilityCoreId), `[${mode}] Stability AI must be cross-rail fallback for BlockRun Images`)

        const enrichment = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'enrichment',
          limit: 50,
          env: envArg,
        })
        assert.equal(enrichment.source, mode)
        const mvRoute = enrichment.routes.find(r => r.id === millionverifierId)
        assert.ok(mvRoute?.fallbacks.some(f => f.id === hunterVerifierId), `[${mode}] Hunter Verifier must be fallback for MillionVerifier`)
        assert.ok(mvRoute?.fallbacks.some(f => f.id === zerobounceId), `[${mode}] ZeroBounce must be fallback for MillionVerifier`)

        const voiceSpeech = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'voice-speech',
          limit: 50,
          env: envArg,
        })
        assert.equal(voiceSpeech.source, mode)
        const telnyxRoute = voiceSpeech.routes.find(r => r.id === telnyxId)
        assert.ok(telnyxRoute?.fallbacks.some(f => f.id === deepgramSpeakId), `[${mode}] Deepgram TTS must be cross-rail fallback for Telnyx TTS`)

        const factVerification = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'fact-verification',
          limit: 50,
          env: envArg,
        })
        assert.equal(factVerification.source, mode)
        const pplxRoute = factVerification.routes.find(r => r.id === perplexityChatId)
        assert.ok(pplxRoute?.fallbacks.some(f => f.id === braveLlmContextId), `[${mode}] Brave LLM Context must be fallback for Perplexity Chat`)
        assert.ok(pplxRoute?.fallbacks.some(f => f.id === takoAnswerId), `[${mode}] Tako Answer must be fallback for Perplexity Chat`)
        assert.ok(pplxRoute?.fallbacks.some(f => f.id === wolframId), `[${mode}] Wolfram|Alpha must be fallback for Perplexity Chat`)

        const domainIntel = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'domain-intel',
          limit: 50,
          env: envArg,
        })
        assert.equal(domainIntel.source, mode)
        const vtRoute = domainIntel.routes.find(r => r.id === virustotalDomainId)
        assert.ok(vtRoute?.fallbacks.some(f => f.id === builtwithDomainId), `[${mode}] BuiltWith must be fallback for VirusTotal Domain`)

        const textNlp = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'text-nlp',
          limit: 50,
          env: envArg,
        })
        assert.equal(textNlp.source, mode)
        const diffbotNlRoute = textNlp.routes.find(r => r.id === diffbotNlId)
        assert.ok(diffbotNlRoute?.fallbacks.some(f => f.id === deepgramAnalyzeId), `[${mode}] Deepgram Analyze must be fallback for Diffbot NL`)

        for (const [capSlug, expectedId] of [
          ['weather-geo', openweatherCurrentId],
          ['prediction-markets', aisaPolymarketOiId],
          ['doc-parse', mathpixOcrId],
          ['code-sandbox', judge0Id],
          ['ai-security', verdictAnswerGateId],
          ['sms-phone', sms4satsId],
          ['domain-intel', satsdnsId],
          ['protocol-tooling', satringAnalyticsId],
          ['utilities', certveraId],
          ['utilities', outsideEntropyId],
        ]) {
          const capRoutes = await getCapabilityRoutes({
            graphStore: graphArg,
            db: testDb,
            slug: capSlug,
            limit: 50,
            env: envArg,
          })
          assert.equal(capRoutes.source, mode)
          assert.ok(capRoutes.routes.some(r => r.id === expectedId), `[${mode}] Expected route in ${capSlug}`)
        }

        // Wave 2D bidirectional cross-rail FALLBACK_FOR chains (L402 <-> MPP <-> x402 & L402 <-> L402)
        const sats4aiTextRoute = aiInference.routes.find(r => r.id === sats4aiTextId)
        assert.ok(sats4aiTextRoute?.fallbacks.some(f => f.id === openaiChatId), `[${mode}] sats4ai-text must fall back to OpenAI MPP Chat`)
        assert.ok(sats4aiTextRoute?.fallbacks.some(f => f.id === blockrunChatId), `[${mode}] sats4ai-text must fall back to BlockRun x402 Chat`)
        const openaiToSats4aiEdge = testDb.prepare(
          "SELECT priority FROM fallback_edges WHERE from_service_id = ? AND to_service_id = ? AND capability_slug = 'ai-inference'"
        ).get(openaiChatId, sats4aiTextId)
        assert.ok(openaiToSats4aiEdge && openaiToSats4aiEdge.priority >= 80, 'sats4ai-text fallback on openai-mpp-chat must use priority >= 80')

        const sats4aiVideoRoute = mediaGen.routes.find(r => r.id === sats4aiVideoId)
        const heygenRoute = mediaGen.routes.find(r => r.id === heygenVideosId)
        assert.ok(sats4aiVideoRoute?.fallbacks.some(f => f.id === heygenVideosId), `[${mode}] sats4ai-video must fall back to HeyGen MPP Videos`)
        assert.ok(heygenRoute?.fallbacks.some(f => f.id === sats4aiVideoId), `[${mode}] HeyGen MPP Videos must have L402 fallback sats4ai-video`)

        const sats4aiImageRoute = mediaGen.routes.find(r => r.id === sats4aiImageId)
        assert.ok(sats4aiImageRoute?.fallbacks.some(f => f.id === falFluxId), `[${mode}] sats4ai-image must fall back to fal.ai FLUX`)
        assert.ok(sats4aiImageRoute?.fallbacks.some(f => f.id === blockrunImagesId), `[${mode}] sats4ai-image must fall back to BlockRun x402 Images`)

        const sats4aiMusicRoute = mediaGen.routes.find(r => r.id === sats4aiMusicId)
        const sunoRoute = mediaGen.routes.find(r => r.id === sunoMusicId)
        assert.ok(sats4aiMusicRoute?.fallbacks.some(f => f.id === sunoMusicId), `[${mode}] sats4ai-music must fall back to Suno`)
        assert.ok(sunoRoute?.fallbacks.some(f => f.id === sats4aiMusicId), `[${mode}] Suno must have L402 fallback sats4ai-music`)

        const sats4aiTtsRoute = voiceSpeech.routes.find(r => r.id === sats4aiTtsId)
        const sats4aiSttRoute = voiceSpeech.routes.find(r => r.id === sats4aiTranscribeId)
        const assemblyRoute = voiceSpeech.routes.find(r => r.id === assemblyaiId)
        assert.ok(sats4aiTtsRoute?.fallbacks.some(f => f.id === elevenlabsTtsId), `[${mode}] sats4ai-tts must fall back to ElevenLabs TTS`)
        assert.ok(sats4aiTtsRoute?.fallbacks.some(f => f.id === telnyxId), `[${mode}] sats4ai-tts must fall back to Telnyx TTS`)
        assert.ok(sats4aiTtsRoute?.fallbacks.some(f => f.id === deepgramSpeakId), `[${mode}] sats4ai-tts must fall back to Deepgram TTS`)
        assert.equal(sats4aiSttRoute?.fallbacks[0]?.id, assemblyaiId, `[${mode}] sats4ai-transcribe primary curated fallback must be AssemblyAI STT`)
        assert.equal(sats4aiSttRoute?.fallbacks[0]?.fallback_source, 'curated', `[${mode}] sats4ai-transcribe primary fallback must be curated`)
        assert.equal(assemblyRoute?.fallbacks[0]?.id, sats4aiTranscribeId, `[${mode}] AssemblyAI STT primary curated fallback must be sats4ai-transcribe`)
        assert.ok(
          !sats4aiSttRoute?.fallbacks.some(f => f.fallback_source === 'curated' && [elevenlabsTtsId, deepgramSpeakId, telnyxId].includes(f.id)),
          `[${mode}] STT must not have curated fallback edges to TTS`
        )

        const sats4aiTranslateRoute = textNlp.routes.find(r => r.id === sats4aiTranslateId)
        const deeplRoute = textNlp.routes.find(r => r.id === deeplTranslateId)
        assert.ok(sats4aiTranslateRoute?.fallbacks.some(f => f.id === deeplTranslateId), `[${mode}] sats4ai-translate must fall back to DeepL`)
        assert.ok(deeplRoute?.fallbacks.some(f => f.id === sats4aiTranslateId), `[${mode}] DeepL must have L402 fallback sats4ai-translate`)

        const myceliaPriceRoute = pricing.routes.find(r => r.id === myceliaBtcUsdId)
        const satspipeFundingRoute = pricing.routes.find(r => r.id === satspipeFundingId)
        const heuristFundingRoute = pricing.routes.find(r => r.id === heuristFundingId)
        assert.ok(myceliaPriceRoute?.fallbacks.some(f => f.id === cgSimpleId), `[${mode}] mycelia-btc-usd must fall back to CoinGecko x402`)
        assert.ok(myceliaPriceRoute?.fallbacks.some(f => f.id === coinmarketcapQuotesId), `[${mode}] mycelia-btc-usd must fall back to CoinMarketCap x402`)
        assert.ok(myceliaPriceRoute?.fallbacks.some(f => f.id === alliumPricesId), `[${mode}] mycelia-btc-usd must fall back to Allium MPP`)
        assert.ok(satspipeFundingRoute?.fallbacks.some(f => f.id === heuristFundingId), `[${mode}] satspipe-funding-rates must fall back to Heurist Funding`)
        assert.ok(heuristFundingRoute?.fallbacks.some(f => f.id === satspipeFundingId), `[${mode}] Heurist Funding must have L402 fallback satspipe-funding-rates`)

        const myceliaGasRoute = onchain.routes.find(r => r.id === myceliaGasEthId)
        const raikiriRoute = onchain.routes.find(r => r.id === raikiriFeeId)
        assert.ok(myceliaGasRoute?.fallbacks.some(f => f.id === alchemyMppRpcId), `[${mode}] mycelia-gas-eth must fall back to Alchemy MPP RPC`)
        const crossChainBtcEthCurated = testDb.prepare(`
          SELECT COUNT(*) AS cnt FROM fallback_edges
          WHERE source = 'curated'
            AND (
              (from_service_id = ? AND to_service_id = ?)
              OR (from_service_id = ? AND to_service_id = ?)
            )
        `).get(raikiriFeeId, myceliaGasEthId, myceliaGasEthId, raikiriFeeId)
        assert.equal(crossChainBtcEthCurated.cnt, 0, 'Must have zero curated fallback_edges between raikiri-btc-fee and mycelia-gas-eth')
        const gasForAlchemyCurated = testDb.prepare(`
          SELECT COUNT(*) AS cnt FROM fallback_edges
          WHERE source = 'curated'
            AND from_service_id IN (?, ?)
            AND to_service_id = ?
        `).get(alchemyMppRpcId, alchemyRpcId, myceliaGasEthId)
        assert.equal(gasForAlchemyCurated.cnt, 0, 'Must have zero curated fallback_edges declaring mycelia-gas-eth as fallback for Alchemy RPC')
        assert.equal(
          myceliaGasRoute?.fallbacks.some(f => f.id === raikiriFeeId && f.fallback_source === 'curated'),
          false,
          `[${mode}] mycelia-gas-eth must not list raikiri-btc-fee as a curated fallback`
        )
        assert.equal(
          raikiriRoute?.fallbacks.some(f => f.id === myceliaGasEthId && f.fallback_source === 'curated'),
          false,
          `[${mode}] raikiri-btc-fee must not list mycelia-gas-eth as a curated fallback`
        )

        const docParse = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'doc-parse',
          limit: 50,
          env: envArg,
        })
        assert.equal(docParse.source, mode)
        const bitrovasMdRoute = docParse.routes.find(r => r.id === bitrovasMarkdownId)
        const mathpixRoute = docParse.routes.find(r => r.id === mathpixOcrId)
        assert.ok(bitrovasMdRoute?.fallbacks.some(f => f.id === mathpixOcrId), `[${mode}] bitrovas-markdown must fall back to Mathpix OCR`)
        assert.ok(mathpixRoute?.fallbacks.some(f => f.id === bitrovasMarkdownId), `[${mode}] Mathpix OCR must have L402 fallback bitrovas-markdown`)

        const tokenSecurity = await getCapabilityRoutes({
          graphStore: graphArg,
          db: testDb,
          slug: 'token-security',
          limit: 50,
          env: envArg,
        })
        assert.equal(tokenSecurity.source, mode)
        const bitrovasPsbtRoute = tokenSecurity.routes.find(r => r.id === bitrovasPsbtId)
        const satsentryUtxoRoute = tokenSecurity.routes.find(r => r.id === satsentryUtxoId)
        assert.ok(bitrovasPsbtRoute?.fallbacks.some(f => f.id === satsentryUtxoId), `[${mode}] bitrovas-psbtcheck must have cross-host L402 fallback satsentry-utxo-hygiene`)
        assert.ok(satsentryUtxoRoute?.fallbacks.some(f => f.id === bitrovasPsbtId), `[${mode}] satsentry-utxo-hygiene must have cross-host L402 fallback bitrovas-psbtcheck`)

        const leExtractRoute = webScraping.routes.find(r => r.id === leExtractId)
        assert.ok(leExtractRoute?.fallbacks.some(f => f.id === firecrawlId), `[${mode}] lightning-enable-extract must fall back to Firecrawl`)
        assert.ok(leExtractRoute?.fallbacks.some(f => f.id === apifyId), `[${mode}] lightning-enable-extract must fall back to Apify`)
      }
    } finally {
      await store.close()
      testDb.close()
    }
  })

  it('Track 2E (#594): retires example-test.yaml idempotently (with/without retired_batch, empty dir, 0 extra txns) and excludes from catalog.jsonl.gz', async () => {
    assert.equal(existsSync(join(ROOT, 'listings', 'example-test.yaml')), false, 'listings/example-test.yaml must be moved out of listings/')
    assert.equal(existsSync(join(ROOT, 'docs', 'examples', 'example-test.yaml')), true, 'docs/examples/example-test.yaml must exist')

    const runRetirementCheck = async (memDb, hasRetiredCols) => {
      memDb.prepare(`
        INSERT INTO services (id, name, url, protocol, source, source_id, status, hostname)
        VALUES ('ex-test-1', 'Test Service (402 Status)', 'https://httpstat.us/402', 'x402', 'exclusive', 'example-test.yaml', 'active', 'httpstat.us')
      `).run()

      // Directory containing ONLY example-test.yaml + featured.yaml -> 0 valid listings parsed
      const emptyDir = makeTempDir('402index-ex-retire-empty-')
      writeFileSync(join(emptyDir, 'example-test.yaml'), 'name: "Test"\nurl: "https://httpstat.us/402"\nprotocol: x402\n', 'utf8')
      writeFileSync(join(emptyDir, 'example-test.yml'), 'name: "Test"\nurl: "https://httpstat.us/402"\nprotocol: x402\n', 'utf8')
      writeFileSync(join(emptyDir, 'featured.yaml'), 'featured_urls: []\n', 'utf8')

      let txnCalls = 0
      const origTransaction = memDb.transaction.bind(memDb)
      memDb.transaction = (fn) => {
        txnCalls++
        return origTransaction(fn)
      }

      const loaded1 = loadListings(memDb, { listingsDir: emptyDir, embedFn: async () => {} })
      assert.equal(loaded1, 0, 'example-test.yaml and example-test.yml must be skipped')
      assert.equal(txnCalls, 0, 'retirement must not open an extra database.transaction() when 0 listings parsed')

      const row1 = memDb.prepare("SELECT status, updated_at FROM services WHERE url = 'https://httpstat.us/402' AND protocol = 'x402'").get()
      assert.equal(row1?.status, 'retired')
      if (hasRetiredCols) {
        const meta = memDb.prepare("SELECT retired_batch, retired_at FROM services WHERE url = 'https://httpstat.us/402' AND protocol = 'x402'").get()
        assert.equal(meta?.retired_batch, 'example-test-cleanup')
        assert.ok(meta?.retired_at, 'retired_at must be populated when column exists')
      }

      // Repeat run executes 0 writes
      const changesBefore = memDb.prepare('SELECT total_changes() AS c').get().c
      const loaded2 = loadListings(memDb, { listingsDir: emptyDir, embedFn: async () => {} })
      const changesAfter = memDb.prepare('SELECT total_changes() AS c').get().c
      assert.equal(loaded2, 0)
      assert.equal(changesAfter - changesBefore, 0, 'repeat loadListings() must perform 0 writes for already-retired example-test row')

      // Non-empty dir still opens exactly 1 transaction
      const nonEmptyDir = makeTempDir('402index-ex-retire-nonempty-')
      writeFileSync(join(nonEmptyDir, 'real.yaml'), 'name: "Real"\nurl: "https://real.example.test/api"\nprotocol: x402\n', 'utf8')
      txnCalls = 0
      const loaded3 = loadListings(memDb, { listingsDir: nonEmptyDir, embedFn: async () => {} })
      assert.equal(loaded3, 1)
      assert.equal(txnCalls, 1, 'non-empty loadListings() must still open exactly 1 transaction')

      // Excluded from catalog.jsonl.gz snapshot
      resetCatalogSnapshotState()
      const snap = await buildCatalogSnapshotAsync(memDb, { mode: 'buffer' })
      assert.ok(snap?.buffer, 'expected snapshot buffer')
      const lines = gunzipSync(snap.buffer).toString('utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      assert.equal(lines.some(r => r.url === 'https://httpstat.us/402'), false, 'retired httpstat.us/402 must not appear in catalog.jsonl.gz')
      assert.equal(lines.some(r => r.url === 'https://real.example.test/api'), true, 'active exclusive listing must appear in catalog.jsonl.gz')
    }

    // 1. Minimal test DB (without retired_batch / retired_at columns)
    const minDb = createTestDb()
    try {
      await runRetirementCheck(minDb, false)
    } finally {
      minDb.close()
    }

    // 2. Full production-like DB (with retired_batch / retired_at columns)
    const fullDb = createRichTestDb()
    fullDb.exec('ALTER TABLE services ADD COLUMN retired_batch TEXT; ALTER TABLE services ADD COLUMN retired_at TEXT;')
    try {
      await runRetirementCheck(fullDb, true)
    } finally {
      fullDb.close()
    }
  })

  it('Track 2E (#594): validates :key+ templates, non-empty schema-valid L402 POST probe_body, zero priority ties, and mpp_intent persistence/hydration', async () => {
    // 1. loadCuratedManifests() rejects probeable :key+ manifest missing input_schema.pathParams.key
    const badCatchAllDir = makeTempDir('402index-curated-catchall-')
    writeFileSync(join(badCatchAllDir, 'bad-storage.yaml'), [
      'slug: bad-storage',
      'name: Bad Catch-All Storage',
      'provider: TestProvider',
      'url: https://storage.example.com/:key+',
      'protocol: MPP',
      'http_method: PUT',
      'supply_tier: tier1_curated',
      'resale_tier: open_mpp',
      'probe_status: probeable',
      'capabilities:',
      '  - utilities',
    ].join('\n'), 'utf8')
    assert.throws(
      () => loadCuratedManifests(badCatchAllDir),
      /unresolved template parameter "key"/i,
      'loadCuratedManifests must reject probeable :key+ manifest without input_schema.pathParams.key'
    )

    // 2. Reject invalid mpp_intent or mpp_intent on non-MPP manifest
    const badIntentDir = makeTempDir('402index-curated-bad-intent-')
    writeFileSync(join(badIntentDir, 'bad-intent.yaml'), [
      'slug: bad-intent',
      'name: Bad Intent',
      'provider: TestProvider',
      'url: https://intent.example.com/v1',
      'protocol: x402',
      'http_method: POST',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'mpp_intent: session',
      'capabilities:',
      '  - utilities',
    ].join('\n'), 'utf8')
    assert.throws(
      () => loadCuratedManifests(badIntentDir),
      /mpp_intent/i,
      'loadCuratedManifests must reject mpp_intent on non-MPP manifest'
    )

    // 3. Validate all real manifests in listings/curated/:
    //    - 0 L402 POST manifests with probe_body: "{}"
    //    - every L402 POST probe_body parses as JSON satisfying input_schema.required & property types
    //    - 0 duplicate (target, capability, priority) tuples
    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    const bySlug = new Map(manifests.map(m => [m.slug, m]))

    const emptyL402 = []
    for (const m of manifests) {
      if (m.protocol === 'L402' && m.http_method === 'POST') {
        assert.ok(typeof m.probe_body === 'string', `${m.slug}: L402 POST must have string probe_body`)
        if (m.probe_body.trim() === '{}') emptyL402.push(m.slug)
        const parsedBody = JSON.parse(m.probe_body)
        assert.equal(typeof parsedBody, 'object')
        assert.ok(parsedBody !== null && !Array.isArray(parsedBody))
        assert.ok(Object.keys(parsedBody).length > 0, `${m.slug}: L402 POST probe_body must not be empty object`)
        const schema = m.input_schema ? JSON.parse(m.input_schema) : null
        if (schema && Array.isArray(schema.required)) {
          for (const reqKey of schema.required) {
            assert.ok(Object.prototype.hasOwnProperty.call(parsedBody, reqKey), `${m.slug}: probe_body missing required key "${reqKey}"`)
          }
        }
        if (schema && schema.properties) {
          for (const [k, v] of Object.entries(parsedBody)) {
            const prop = schema.properties[k]
            if (!prop?.type) continue
            if (prop.type === 'string') assert.equal(typeof v, 'string', `${m.slug}.${k} must be string`)
            else if (prop.type === 'integer') assert.ok(Number.isInteger(v), `${m.slug}.${k} must be integer`)
            else if (prop.type === 'number') assert.equal(typeof v, 'number', `${m.slug}.${k} must be number`)
            else if (prop.type === 'boolean') assert.equal(typeof v, 'boolean', `${m.slug}.${k} must be boolean`)
            else if (prop.type === 'array') assert.ok(Array.isArray(v), `${m.slug}.${k} must be array`)
            else if (prop.type === 'object') assert.ok(v && typeof v === 'object' && !Array.isArray(v), `${m.slug}.${k} must be object`)
          }
        }
      }
    }
    assert.deepEqual(emptyL402, [], 'Zero curated L402 POST manifests may have probe_body: "{}"')

    const seenPriorityTuples = new Map()
    const duplicateTuples = []
    for (const m of manifests) {
      for (const fb of m.fallback_for) {
        const tuple = `${fb.target}|${fb.capability}|${fb.priority}`
        if (seenPriorityTuples.has(tuple)) {
          duplicateTuples.push(`${tuple} (${seenPriorityTuples.get(tuple)} vs ${m.slug})`)
        } else {
          seenPriorityTuples.set(tuple, m.slug)
        }
      }
    }
    assert.deepEqual(duplicateTuples, [], `Zero duplicate (target, capability, priority) tuples allowed, found: ${duplicateTuples.join(', ')}`)

    // 4. mpp_intent tags on manifests + real :memory: SQLite persistence, orphan reconciliation, and discovery hydration
    for (const sessionSlug of ['conduit-mpp-rpc', 'anthropic-mpp', 'anthropic-mpp-chat', 'openai-mpp-responses', 'kernel-browsers']) {
      assert.equal(bySlug.get(sessionSlug)?.mpp_intent, 'session', `${sessionSlug} must have mpp_intent: session`)
    }
    assert.equal(bySlug.get('browserbase')?.mpp_intent, null, 'browserbase must have mpp_intent: null')

    const testDb = createRichTestDb()
    try {
      const synced = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      const conduitId = synced.servicesBySlug['conduit-mpp-rpc']
      const browserbaseId = synced.servicesBySlug.browserbase
      const alchemyMppId = synced.servicesBySlug['alchemy-mpp-rpc']

      assert.equal(testDb.prepare('SELECT mpp_intent FROM services WHERE id = ?').get(conduitId)?.mpp_intent, 'session')
      assert.equal(testDb.prepare('SELECT mpp_intent FROM services WHERE id = ?').get(browserbaseId)?.mpp_intent, null)

      // All 33+ Wave-A-unsettleable curated rows remain active in public directory
      const unsettleableCount = testDb.prepare(`
        SELECT COUNT(*) AS c FROM services
        WHERE status = 'active'
          AND (
            (protocol = 'MPP' AND payment_network = 'Tempo' AND payment_asset = 'OUSD')
            OR (protocol = 'x402' AND payment_network = 'Solana')
            OR (protocol = 'MPP' AND payment_network = 'Stripe')
            OR (protocol = 'MPP' AND mpp_intent = 'session')
          )
      `).get().c
      assert.ok(unsettleableCount >= 31, `Expected >= 31 active unsettleable curated rows in public DB, got ${unsettleableCount}`)

      // Hydrated via discoverServicesV2, getCapabilityRoutes, and getServiceFallbacks
      testDb.prepare("UPDATE services SET health_status = 'healthy' WHERE id IN (?, ?)").run(conduitId, alchemyMppId)
      const disc = await discoverServicesV2({ graphStore: null, db: testDb, q: 'Conduit', limit: 20 })
      const conduitDisc = disc.candidates.find(c => c.id === conduitId)
      assert.equal(conduitDisc?.mpp_intent, 'session')

      const routes = await getCapabilityRoutes({ graphStore: null, db: testDb, slug: 'onchain-data', limit: 100 })
      const conduitRoute = routes.routes.find(r => r.id === conduitId)
      assert.equal(conduitRoute?.mpp_intent, 'session')
      const alchemyRoute = routes.routes.find(r => r.id === alchemyMppId)
      const conduitFbOnAlchemy = alchemyRoute?.fallbacks.find(f => f.id === conduitId)
      assert.equal(conduitFbOnAlchemy?.mpp_intent, 'session')

      const fbs = await getServiceFallbacks({ graphStore: null, db: testDb, serviceId: alchemyMppId, limit: 20 })
      const conduitFb = fbs.fallbacks.find(f => f.id === conduitId)
      assert.equal(conduitFb?.mpp_intent, 'session')

      // Orphan reconciliation clears mpp_intent
      const emptyCuratedDir = makeTempDir('402index-curated-orphan-intent-')
      syncCuratedManifests({ database: testDb, manifestsDir: emptyCuratedDir })
      assert.equal(testDb.prepare('SELECT mpp_intent FROM services WHERE id = ?').get(conduitId)?.mpp_intent, null)
    } finally {
      testDb.close()
    }
  })

  it('Wave 3A (#606): validates privacy_tier schema, SQLite persistence/0-write idempotency/orphan clearing, and SQLite+LadybugDB hydration', async (t) => {
    // 1. loadCuratedManifests accepts green | yellow | red | omitted | null and rejects invalid values
    const validDir = makeTempDir('402index-privacy-valid-')
    const mkYaml = (slug, url, privacyLine = '') => [
      `slug: ${slug}`,
      `name: "Svc ${slug}"`,
      `provider: "Provider ${slug}"`,
      `url: "${url}"`,
      'protocol: x402',
      'http_method: GET',
      'supply_tier: tier1_curated',
      'resale_tier: open_x402',
      'probe_status: probeable',
      'price_usd: 0.01',
      privacyLine,
      'capabilities:',
      '  - data-api',
    ].filter(Boolean).join('\n')

    writeFileSync(join(validDir, 'p-green.yaml'), mkYaml('p-green', 'https://green.example.test/v1', 'privacy_tier: green'), 'utf8')
    writeFileSync(join(validDir, 'p-yellow.yaml'), mkYaml('p-yellow', 'https://yellow.example.test/v1', 'privacy_tier: yellow'), 'utf8')
    writeFileSync(join(validDir, 'p-red.yaml'), [
      mkYaml('p-red', 'https://red.example.test/v1', 'privacy_tier: red'),
      'fallback_for:',
      '  - target: p-green',
      '    capability: data-api',
      '    priority: 10',
    ].join('\n'), 'utf8')
    writeFileSync(join(validDir, 'p-null.yaml'), mkYaml('p-null', 'https://null.example.test/v1', 'privacy_tier: null'), 'utf8')
    writeFileSync(join(validDir, 'p-omitted.yaml'), [
      mkYaml('p-omitted', 'https://omitted.example.test/v1'),
      'fallback_for:',
      '  - target: p-green',
      '    capability: data-api',
      '    priority: 20',
    ].join('\n'), 'utf8')

    const loaded = loadCuratedManifests(validDir)
    const loadedBySlug = new Map(loaded.map(m => [m.slug, m]))
    assert.equal(loadedBySlug.get('p-green')?.privacy_tier, 'green')
    assert.equal(loadedBySlug.get('p-yellow')?.privacy_tier, 'yellow')
    assert.equal(loadedBySlug.get('p-red')?.privacy_tier, 'red')
    assert.equal(loadedBySlug.get('p-null')?.privacy_tier, null)
    assert.equal(loadedBySlug.get('p-omitted')?.privacy_tier, null)

    for (const [label, badLine] of [
      ['unknown string blue', 'privacy_tier: blue'],
      ['numeric value 123', 'privacy_tier: 123'],
      ['boolean value true', 'privacy_tier: true'],
      ['empty string', 'privacy_tier: ""'],
    ]) {
      const badDir = makeTempDir('402index-privacy-bad-')
      writeFileSync(join(badDir, 'bad.yaml'), mkYaml('bad', 'https://bad.example.test/v1', badLine), 'utf8')
      assert.throws(
        () => loadCuratedManifests(badDir),
        /privacy_tier/i,
        `loadCuratedManifests must reject invalid privacy_tier: ${label}`
      )
    }

    // 2. Real :memory: SQLite persistence, 0-write repeat sync, update propagation, and orphan clearing
    const testDb = createRichTestDb()
    try {
      const r1 = syncCuratedManifests({ database: testDb, manifestsDir: validDir })
      assert.equal(r1.synced, 5)
      const greenId = r1.servicesBySlug['p-green']
      const yellowId = r1.servicesBySlug['p-yellow']
      const redId = r1.servicesBySlug['p-red']
      const omittedId = r1.servicesBySlug['p-omitted']

      assert.equal(testDb.prepare('SELECT privacy_tier FROM services WHERE id = ?').get(greenId)?.privacy_tier, 'green')
      assert.equal(testDb.prepare('SELECT privacy_tier FROM services WHERE id = ?').get(yellowId)?.privacy_tier, 'yellow')
      assert.equal(testDb.prepare('SELECT privacy_tier FROM services WHERE id = ?').get(redId)?.privacy_tier, 'red')
      assert.equal(testDb.prepare('SELECT privacy_tier FROM services WHERE id = ?').get(omittedId)?.privacy_tier, null)

      testDb.exec("UPDATE services SET updated_at = '2020-01-01 00:00:00', health_status = 'healthy'")
      const beforeRepeat = testDb.prepare('SELECT total_changes() AS c').get().c
      const r2 = syncCuratedManifests({ database: testDb, manifestsDir: validDir })
      const afterRepeat = testDb.prepare('SELECT total_changes() AS c').get().c
      assert.equal(afterRepeat - beforeRepeat, 0, 'repeat sync with unchanged privacy_tier must execute 0 writes')
      assert.equal(r2.updated, 0)
      assert.equal(
        testDb.prepare("SELECT COUNT(*) AS c FROM services WHERE updated_at != '2020-01-01 00:00:00'").get().c,
        0,
        'repeat sync must not bump updated_at'
      )

      // Update privacy_tier from yellow -> green and verify write + updated_at bump
      writeFileSync(join(validDir, 'p-yellow.yaml'), mkYaml('p-yellow', 'https://yellow.example.test/v1', 'privacy_tier: green'), 'utf8')
      const r3 = syncCuratedManifests({ database: testDb, manifestsDir: validDir })
      assert.equal(r3.updated, 1)
      const yellowAfter = testDb.prepare('SELECT privacy_tier, updated_at FROM services WHERE id = ?').get(yellowId)
      assert.equal(yellowAfter.privacy_tier, 'green')
      assert.notEqual(yellowAfter.updated_at, '2020-01-01 00:00:00')

      // 3. Hydration in both sqlite-fallback and real :memory: LadybugDB
      const runHydrationAssertions = async (mode, graphStore, env) => {
        const disc = await discoverServicesV2({
          graphStore,
          db: testDb,
          q: 'Svc p-',
          protocol: 'x402',
          capability: 'data-api',
          maxPriceUsd: 0.05,
          limit: 20,
          env,
        })
        assert.equal(disc.source, mode)
        const discById = new Map(disc.candidates.map(c => [c.id, c]))
        assert.equal(discById.get(greenId)?.privacy_tier, 'green', `[${mode}] discover green`)
        assert.equal(discById.get(redId)?.privacy_tier, 'red', `[${mode}] discover red`)
        assert.equal(discById.get(omittedId)?.privacy_tier, null, `[${mode}] discover null`)

        const routes = await getCapabilityRoutes({
          graphStore,
          db: testDb,
          slug: 'data-api',
          limit: 20,
          env,
        })
        assert.equal(routes.source, mode)
        const greenRoute = routes.routes.find(r => r.id === greenId)
        assert.equal(greenRoute?.privacy_tier, 'green', `[${mode}] route green`)
        assert.equal(greenRoute?.fallbacks.find(f => f.id === redId)?.privacy_tier, 'red', `[${mode}] route fallback red`)
        assert.equal(greenRoute?.fallbacks.find(f => f.id === omittedId)?.privacy_tier, null, `[${mode}] route fallback null`)

        const fbs = await getServiceFallbacks({
          graphStore,
          db: testDb,
          serviceId: greenId,
          limit: 20,
          env,
        })
        assert.equal(fbs.source, mode)
        assert.equal(fbs.fallbacks.find(f => f.id === redId)?.privacy_tier, 'red', `[${mode}] service fallback red`)
        assert.equal(fbs.fallbacks.find(f => f.id === omittedId)?.privacy_tier, null, `[${mode}] service fallback null`)
      }

      await runHydrationAssertions('sqlite-fallback', null, { GRAPH_SEARCH_ENABLED: 'false' })

      if (assertLadybugOrSkip(t)) {
        const store = createGraphStore({ dbPath: ':memory:', env: { GRAPH_ENABLED: 'true' } })
        await store.applySchema()
        try {
          const syncRes = await syncGraphOnce({
            database: testDb,
            graphStore: store,
            forceFull: true,
            env: { GRAPH_ENABLED: 'true' },
          })
          assert.equal(syncRes.ok, true)
          await runHydrationAssertions('graph', store, { GRAPH_SEARCH_ENABLED: 'true' })
        } finally {
          await store.close()
        }
      }

      // 4. Orphan reconciliation clears privacy_tier = NULL
      const emptyDir = makeTempDir('402index-privacy-orphan-')
      const rOrphan = syncCuratedManifests({ database: testDb, manifestsDir: emptyDir })
      assert.ok(rOrphan.orphansReconciled >= 5)
      assert.equal(testDb.prepare('SELECT privacy_tier FROM services WHERE id = ?').get(greenId)?.privacy_tier, null)
      assert.equal(testDb.prepare('SELECT privacy_tier FROM services WHERE id = ?').get(redId)?.privacy_tier, null)
    } finally {
      testDb.close()
    }
  })

  it('Wave 3A (#606): enforces proxy retirement, privacy_tier tagging, router capability safety, and full-protocol probe validation across listings/curated/', () => {
    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    const bySlug = new Map(manifests.map(m => [m.slug, m]))

    // 1. All 11 deleted proxy slugs are absent
    const deletedSlugs = [
      'firecrawl-v2-scrape',
      'firecrawl-v2-search',
      'firecrawl-v2-extract',
      'edgar-facts',
      'edgar-fulltext-search',
      'edgar-submissions',
      'ofac-screen',
      'tavily-mpp-search',
      'tavily-mpp-crawl',
      'coingecko-mpp-simple-price',
      'brave-mpp-answers',
    ]
    for (const slug of deletedSlugs) {
      assert.equal(bySlug.has(slug), false, `Retired proxy slug "${slug}" must be deleted`)
    }

    // 2. firecrawl replaced in place with 1P x402 scrape, parallel upgraded to /api/search
    const fc = bySlug.get('firecrawl')
    assert.ok(fc, 'firecrawl manifest must exist')
    assert.equal(fc.url, 'https://api.firecrawl.dev/v1/x402/scrape')
    assert.equal(fc.protocol, 'x402')
    assert.equal(fc.resale_tier, 'open_x402')
    assert.equal(fc.payment_asset, 'USDC')
    assert.equal(fc.payment_network, 'Base')
    assert.deepEqual(fc.capabilities, ['web-scraping'])
    assert.equal(fc.privacy_tier, 'green')

    const par = bySlug.get('parallel')
    assert.ok(par, 'parallel manifest must exist')
    assert.equal(par.url, 'https://parallelmpp.dev/api/search')
    assert.equal(par.probe_body, '{"objective":"bitcoin protocol news"}')
    assert.equal(par.privacy_tier, 'green')

    // 3. Six outbound egress manifests tagged privacy_tier: red; telnyx NOT tagged red
    const redSlugs = [
      'agentmail',
      'agentmail-domains',
      'stableemail-inbox-buy',
      'stableemail-send',
      'stablephone-call',
      'sms4sats-order',
    ]
    for (const slug of redSlugs) {
      assert.equal(bySlug.get(slug)?.privacy_tier, 'red', `${slug} must be tagged privacy_tier: red`)
    }
    assert.notEqual(bySlug.get('telnyx')?.privacy_tier, 'red', 'telnyx must not be tagged privacy_tier: red')

    // 4. All 37 net-new Wave 3A manifests + existing Wave 3A provider manifests carry privacy_tier: green
    const wave3aNewSlugs = [
      'brave-llm-context',
      'brave-news-search',
      'brave-videos-search',
      'brave-images-search',
      'brave-local-place-search',
      'brave-local-pois',
      'brave-local-descriptions',
      'firecrawl-x402-search',
      'exa-x402',
      'exa-contents-x402',
      'parallel-task',
      'financial-datasets-earnings',
      'financial-datasets-segmented-revenues',
      'financial-datasets-company-facts',
      'financial-datasets-metrics',
      'coinmarketcap-quotes',
      'coinmarketcap-listings',
      'coinmarketcap-dex-pairs',
      'allium-prices',
      'allium-wallet-balances',
      'allium-wallet-pnl',
      'aisa-airbnb-search',
      'aisa-polymarket-oi',
      'aisa-google-flights',
      'tako-answer',
      'tako-contents',
      'tako-visualize',
      'nansen-mpp-profiler-balance',
      'nansen-mpp-smart-money-dex-trades',
      'nansen-mpp-smart-money-holdings',
      'nansen-mpp-smart-money-netflow',
      'nansen-mpp-tgm-flows',
      'nansen-mpp-token-screener',
      'stabletravel-awards',
      'stabletravel-flight-status',
      'dripstack-stock-picks',
      'outside-hardware-entropy',
    ]
    assert.equal(wave3aNewSlugs.length, 37)

    const wave3aExistingSlugs = [
      'brave-search',
      'exa',
      'exa-contents',
      'parallel',
      'parallel-extract',
      'parallel-responses',
      'tako-search',
      'stabletravel-flights',
      'financial-datasets',
      'financial-datasets-balance-sheets',
      'financial-datasets-cash-flow',
      'financial-datasets-filings',
      'financial-datasets-insider-trades',
      'financial-datasets-prices',
      'financial-datasets-prices-snapshot',
      'nansen-profiler-balance',
      'nansen-smart-money-dex-trades',
      'nansen-smart-money-holdings',
      'nansen-smart-money-netflow',
      'nansen-tgm-flows',
      'nansen-token-screener',
    ]

    for (const slug of [...wave3aNewSlugs, ...wave3aExistingSlugs]) {
      const m = bySlug.get(slug)
      assert.ok(m, `Missing Wave 3A manifest: ${slug}`)
      assert.equal(m.privacy_tier, 'green', `${slug} must carry privacy_tier: green`)
    }

    // 5. Router capability-dispatch safety & provider-specific invariants
    for (const slug of [
      'brave-llm-context',
      'brave-news-search',
      'brave-videos-search',
      'brave-images-search',
      'brave-local-place-search',
      'brave-local-pois',
      'brave-local-descriptions',
      'parallel-task',
    ]) {
      assert.equal(
        bySlug.get(slug).capabilities.includes('web-search'),
        false,
        `${slug} must NOT carry web-search capability`
      )
    }
    assert.deepEqual(bySlug.get('firecrawl-x402-search').capabilities, ['web-search'])
    assert.equal(bySlug.get('firecrawl-x402-search').capabilities.includes('web-scraping'), false)

    for (const slug of [
      'financial-datasets-earnings',
      'financial-datasets-segmented-revenues',
      'financial-datasets-company-facts',
      'financial-datasets-metrics',
    ]) {
      assert.equal(bySlug.get(slug).resale_tier, 'commercial_self_serve', `${slug} must use commercial_self_serve`)
    }

    // Dual-rail Exa & Nansen never protocol: both and zero same-host fallback_for edges
    for (const m of manifests) {
      assert.notEqual(m.protocol, 'both', `${m.slug} must not use protocol: both`)
      for (const fb of m.fallback_for) {
        const target = bySlug.get(fb.target)
        assert.notEqual(m.hostname, target.hostname, `Same-host fallback_for forbidden: ${m.slug} -> ${fb.target}`)
      }
    }

    // 6. Full-protocol probe validation across L402, x402, and MPP
    const wave3aNewSet = new Set(wave3aNewSlugs)
    for (const m of manifests) {
      if (m.probe_status !== 'probeable') continue
      assert.equal(new URL(m.url).search, '', `${m.slug}: probeable url must not embed query strings`)
      const schema = m.input_schema ? JSON.parse(m.input_schema) : null

      if (m.http_method === 'POST' || m.http_method === 'PUT') {
        if (wave3aNewSet.has(m.slug)) {
          assert.equal(typeof m.probe_body, 'string', `${m.slug}: Wave 3A POST manifest must have JSON string probe_body`)
          const parsed = JSON.parse(m.probe_body)
          const isNonEmptyObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length > 0
          const isNonEmptyArr = Array.isArray(parsed) && parsed.length > 0
          assert.ok(isNonEmptyObj || isNonEmptyArr, `${m.slug}: Wave 3A POST probe_body must be a non-empty JSON object or array`)
        }
        if (schema && Array.isArray(schema.required) && schema.required.length > 0) {
          assert.equal(typeof m.probe_body, 'string', `${m.slug} (${m.protocol}): POST/PUT with input_schema.required must define probe_body`)
          const parsed = JSON.parse(m.probe_body)
          assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), `${m.slug}: probe_body must be a JSON object when input_schema.required is set`)
          for (const reqKey of schema.required) {
            assert.ok(
              Object.prototype.hasOwnProperty.call(parsed, reqKey),
              `${m.slug} (${m.protocol}): probe_body missing required key "${reqKey}"`
            )
          }
          if (schema.properties) {
            for (const [k, v] of Object.entries(parsed)) {
              const prop = schema.properties[k]
              if (!prop?.type) continue
              if (prop.type === 'string') assert.equal(typeof v, 'string', `${m.slug}.${k} must be string`)
              else if (prop.type === 'integer') assert.ok(Number.isInteger(v), `${m.slug}.${k} must be integer`)
              else if (prop.type === 'number') assert.equal(typeof v, 'number', `${m.slug}.${k} must be number`)
              else if (prop.type === 'boolean') assert.equal(typeof v, 'boolean', `${m.slug}.${k} must be boolean`)
              else if (prop.type === 'array') assert.ok(Array.isArray(v), `${m.slug}.${k} must be array`)
              else if (prop.type === 'object') assert.ok(v && typeof v === 'object' && !Array.isArray(v), `${m.slug}.${k} must be object`)
            }
          }
        }
      }

      if (m.http_method === 'GET' && schema && Array.isArray(schema.required) && schema.required.length > 0) {
        const qp = schema.queryParams || {}
        const pp = schema.pathParams || {}
        for (const reqKey of schema.required) {
          const val = Object.prototype.hasOwnProperty.call(qp, reqKey) ? qp[reqKey] : pp[reqKey]
          const isScalar = (typeof val === 'string' && val.trim() !== '') ||
            (typeof val === 'number' && Number.isFinite(val)) ||
            typeof val === 'boolean'
          assert.ok(
            isScalar,
            `${m.slug} (${m.protocol}): GET manifest with required "${reqKey}" must provide scalar queryParams or pathParams`
          )
          const prop = schema.properties?.[reqKey]
          if (prop?.type === 'string') assert.equal(typeof val, 'string', `${m.slug}.${reqKey} must be string (quote 0x hex values in YAML)`)
          else if (prop?.type === 'integer') assert.ok(Number.isInteger(val), `${m.slug}.${reqKey} must be integer`)
          else if (prop?.type === 'number') assert.equal(typeof val, 'number', `${m.slug}.${reqKey} must be number`)
          else if (prop?.type === 'boolean') assert.equal(typeof val, 'boolean', `${m.slug}.${reqKey} must be boolean`)
        }
      }
    }
  })

  it('syncs coinmarketcap-dex-pairs at /x402/v4/dex/pairs/quotes/latest as tier1_curated and retires a sole-source v4.1 row with curated capabilities pruned (#642)', () => {
    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    const cmcDex = manifests.find(m => m.slug === 'coinmarketcap-dex-pairs')
    assert.ok(cmcDex, 'coinmarketcap-dex-pairs manifest must exist')
    assert.equal(cmcDex.url, 'https://pro-api.coinmarketcap.com/x402/v4/dex/pairs/quotes/latest')
    assert.equal(
      resolveProbeUrl(cmcDex.url, cmcDex.input_schema),
      'https://pro-api.coinmarketcap.com/x402/v4/dex/pairs/quotes/latest?network_slug=ethereum&contract_address=0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640'
    )

    const testDb = createRichTestDb()
    const oldId = 'cmc-dex-v41-legacy'
    const oldUrl = 'https://pro-api.coinmarketcap.com/x402/v4.1/dex/pairs/quotes/latest'
    testDb.prepare(`
      INSERT INTO services (
        id, name, description, url, protocol, http_method, provider,
        supply_tier, resale_tier, probe_status, source, source_id, status, hostname
      ) VALUES (
        @id, 'CoinMarketCap DEX Pair Quotes', 'Legacy v4.1 row', @url, 'x402', 'GET', 'CoinMarketCap',
        'tier1_curated', 'open_x402', 'probeable', 'curated', 'curated/coinmarketcap-dex-pairs.yaml',
        'active', 'pro-api.coinmarketcap.com'
      )
    `).run({ id: oldId, url: oldUrl })

    testDb.prepare(`
      INSERT INTO endpoint_capabilities (service_id, capability_slug, confidence, source)
      VALUES (?, 'onchain-data', 1.0, 'curated'), (?, 'finance-pricing', 1.0, 'curated')
    `).run(oldId, oldId)

    const res = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
    assert.ok(res.orphansReconciled >= 1, 'pre-existing sole-source v4.1 row must be reconciled as an orphan')

    const activeV4 = testDb.prepare(
      'SELECT * FROM services WHERE url = ? AND protocol = ?'
    ).get('https://pro-api.coinmarketcap.com/x402/v4/dex/pairs/quotes/latest', 'x402')
    assert.ok(activeV4, 'v4 coinmarketcap-dex-pairs service row must be created')
    assert.equal(activeV4.status, 'active')
    assert.equal(activeV4.supply_tier, 'tier1_curated')
    assert.equal(activeV4.source_id, 'curated/coinmarketcap-dex-pairs.yaml')

    const v4Caps = testDb.prepare(
      "SELECT capability_slug FROM endpoint_capabilities WHERE service_id = ? AND source = 'curated' ORDER BY capability_slug"
    ).all(activeV4.id).map(r => r.capability_slug)
    assert.deepEqual(v4Caps, ['finance-pricing', 'onchain-data'])

    const retiredOld = testDb.prepare('SELECT * FROM services WHERE id = ?').get(oldId)
    assert.equal(retiredOld.status, 'retired', 'sole-source v4.1 row must be retired')
    assert.equal(retiredOld.supply_tier, null, 'retired v4.1 row must have supply_tier cleared')
    assert.equal(retiredOld.source_id, null, 'retired v4.1 row must have source_id cleared')

    const oldCaps = testDb.prepare(
      "SELECT capability_slug FROM endpoint_capabilities WHERE service_id = ? AND source = 'curated'"
    ).all(oldId)
    assert.equal(oldCaps.length, 0, 'curated endpoint_capabilities for retired v4.1 row must be pruned')
  })

  it('Issue #664: tags 11 verified zero-PII curated L402 manifests privacy_tier: green, keeps sms4sats-order red, and serves all 11 via protocol=L402&privacy_tier=green', async () => {
    const GREEN_L402_SLUGS = [
      'mycelia-btc-usd',
      'mycelia-oi-btc-usd',
      'mycelia-gas-eth',
      'mycelia-peg-usdc',
      'compute-oracle-h100-trends',
      'compute-oracle-a100',
      'satring-analytics',
      'satspipe-fear-greed',
      'satspipe-funding-rates',
      'satspipe-yield-curve',
      'raikiri-btc-fee',
    ]

    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    const bySlug = new Map(manifests.map(m => [m.slug, m]))

    for (const slug of GREEN_L402_SLUGS) {
      const m = bySlug.get(slug)
      assert.ok(m, `expected curated L402 manifest ${slug}`)
      assert.equal(m.protocol, 'L402', `${slug} must be L402`)
      assert.equal(m.http_method, 'GET', `${slug} must be GET`)
      assert.equal(m.privacy_tier, 'green', `${slug} must carry privacy_tier: green`)
    }
    assert.equal(bySlug.get('sms4sats-order')?.privacy_tier, 'red', 'sms4sats-order must remain privacy_tier: red')

    // 1. Direct queryServices on isolated :memory: SQLite DB
    const testDb = createRichTestDb()
    try {
      const synced = syncCuratedManifests({ database: testDb, manifestsDir: CURATED_MANIFESTS_DIR })
      const res = queryServices(testDb, { protocol: 'L402', privacy_tier: 'green', rawLimit: '200' })
      const returnedIds = new Set(res.services.map(s => s.id))
      for (const slug of GREEN_L402_SLUGS) {
        assert.ok(returnedIds.has(synced.servicesBySlug[slug]), `queryServices(protocol=L402, privacy_tier=green) must include ${slug}`)
      }
      assert.equal(returnedIds.has(synced.servicesBySlug['sms4sats-order']), false, 'sms4sats-order must not appear in privacy_tier=green')
    } finally {
      testDb.close()
    }

    // 2. HTTP GET /api/v1/services?protocol=L402&privacy_tier=green
    const syncedHttp = syncCuratedManifests({ database: db, manifestsDir: CURATED_MANIFESTS_DIR })
    const apiBase = await startServer()
    try {
      const httpRes = await fetch(`${apiBase}/api/v1/services?protocol=L402&privacy_tier=green&limit=200`)
      assert.equal(httpRes.status, 200)
      const body = await httpRes.json()
      const httpIds = new Set(body.services.map(s => s.id))
      for (const slug of GREEN_L402_SLUGS) {
        assert.ok(httpIds.has(syncedHttp.servicesBySlug[slug]), `HTTP /api/v1/services?protocol=L402&privacy_tier=green must include ${slug}`)
      }
      assert.equal(httpIds.has(syncedHttp.servicesBySlug['sms4sats-order']), false, 'HTTP response must exclude sms4sats-order')
    } finally {
      await stopServer()
    }
  })

  it('Issue #693: coinmarketcap-quotes manifest declares minLength: 1 on symbol/slug/id, oneOf across them, no top-level required, and queryParams.symbol = BTC', () => {
    const manifests = loadCuratedManifests(CURATED_MANIFESTS_DIR)
    const cmcQuotes = manifests.find(m => m.slug === 'coinmarketcap-quotes')
    assert.ok(cmcQuotes, 'Missing curated manifest: coinmarketcap-quotes')
    const schema = JSON.parse(cmcQuotes.input_schema)

    assert.equal(schema.properties?.symbol?.minLength, 1)
    assert.equal(schema.properties?.slug?.minLength, 1)
    assert.equal(schema.properties?.id?.minLength, 1)
    assert.deepEqual(schema.oneOf, [
      { required: ['symbol'] },
      { required: ['slug'] },
      { required: ['id'] },
    ])
    assert.equal(schema.required, undefined, 'coinmarketcap-quotes must not declare top-level required')
    assert.deepEqual(schema.queryParams, { symbol: 'BTC' })
  })
})
