import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import { ensureEndpointVerificationsSchema, purgeSoftDeleted } from '../src/db.js'
import {
  verifyServiceClaims,
  persistVerification,
  getVerification,
  canonicalJson,
} from '../src/services/claim-check.js'

// ─── Fixture Helpers ─────────────────────────────────────────────────────────

const PUBLIC_RESOLVE = async () => [{ address: '93.184.216.34', family: 4 }]

const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const PAY_TO_EVM = '0x1234567890abcdef1234567890abcdef12345678'
const TEMPO_USDC = '0x20c000000000000000000000b9537d11c60e8b50'

// Valid BOLT11 invoice (20u = 2000 sats = 2,000,000 msat) from light-bolt11-decoder suite
const VALID_BOLT11 = 'lnbc20u1p3y0x3hpp5743k2g0fsqqxj7n8qzuhns5gmkk4djeejk3wkp64ppevgekvc0jsdqcve5kzar2v9nr5gpqd4hkuetesp5ez2g297jduwc20t6lmqlsg3man0vf2jfd8ar9fh8fhn2g8yttfkqxqy9gcqcqzys9qrsgqrzjqtx3k77yrrav9hye7zar2rtqlfkytl094dsp0ms5majzth6gt7ca6uhdkxl983uywgqqqqlgqqqvx5qqjqrzjqd98kxkpyw0l9tyy8r8q57k7zpy9zjmh6sez752wj6gcumqnj3yxzhdsmg6qq56utgqqqqqqqqqqqeqqjq7jd56882gtxhrjm03c93aacyfy306m4fq0tskf83c0nmet8zc2lxyyg3saz8x6vwcp26xnrlagf9semau3qm2glysp7sv95693fphvsp54l567'
const VALID_BOLT11_PAYMENT_HASH = 'f5636521e98000697a6700b979c288ddad56cb3995a2eb07550872c466ccc3e5'

// Passes regex isValidInvoice() (lnbc + >100 alnum chars) but fails light-bolt11-decoder decode()
const UNDECODABLE_INVOICE = 'lnbc1500n1pjk4m0kpp5qwjz8drz5tn3kxh6y9fghp7z4k2ksaj9q5a7sj5sz8t2qxcwqqdqqcqzpgxqyz5vqsp5usyc4lk9chsfp53kvcnvq456ganh60d89reykdngsmtj6yw3nhvq9qyyssqjcmp6lknzw8zehjvwener5yh6wk4fkdj6kpetv9dzx7nnnnz'

function writeVarint(value) {
  const bytes = []
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80)
    value >>>= 7
  }
  bytes.push(value & 0x7f)
  return Buffer.from(bytes)
}

function buildV2Macaroon(paymentHashHex, tokenByte = 0x42, sigByte = 0xaa) {
  const id = Buffer.alloc(66)
  id.writeUInt16BE(0, 0)
  Buffer.from(paymentHashHex, 'hex').copy(id, 2)
  Buffer.alloc(32, tokenByte).copy(id, 34)
  const sig = Buffer.alloc(32, sigByte)
  return Buffer.concat([
    Buffer.from([0x02, 0x02]),
    writeVarint(id.length),
    id,
    Buffer.from([0x00, 0x06]),
    writeVarint(sig.length),
    sig,
    Buffer.from([0x00]),
  ]).toString('base64')
}

const MATCHING_MACAROON = buildV2Macaroon(VALID_BOLT11_PAYMENT_HASH, 0x42, 0xaa)
const ROTATED_MATCHING_MACAROON = buildV2Macaroon(VALID_BOLT11_PAYMENT_HASH, 0x99, 0xbb)
const MISMATCHED_MACAROON = buildV2Macaroon('ff'.repeat(32), 0x42, 0xaa)

function encodeX402Header(payload) {
  return Buffer.from(JSON.stringify(payload)).toString('base64')
}

function encodeMppRequest(payload) {
  return Buffer.from(JSON.stringify(payload)).toString('base64url')
}

function makeResponse({ status = 402, headers = {}, body = '' } = {}) {
  const hdrs = new Headers(headers)
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body
  const stream = new ReadableStream({
    start(controller) {
      if (bytes && bytes.byteLength > 0) controller.enqueue(bytes)
      controller.close()
    },
  })
  return {
    status,
    headers: hdrs,
    body: stream,
    async text() {
      return bytes ? bytes.toString('utf8') : ''
    },
  }
}

function makeMemoryDb({ withVerifications = true } = {}) {
  const mem = new Database(':memory:')
  mem.pragma('foreign_keys = ON')
  mem.exec(`
    CREATE TABLE services (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      url TEXT NOT NULL,
      protocol TEXT NOT NULL,
      source TEXT NOT NULL,
      provider_deleted INTEGER DEFAULT 0,
      deleted_at TEXT
    );
    CREATE TABLE health_checks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_id TEXT NOT NULL REFERENCES services(id),
      status TEXT NOT NULL
    );
    CREATE TABLE service_embeddings (
      service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE NO ACTION,
      embedding BLOB NOT NULL,
      model TEXT NOT NULL,
      embedded_at INTEGER NOT NULL
    );
  `)
  if (withVerifications) {
    ensureEndpointVerificationsSchema(mem)
  }
  return mem
}

// ─── 1. Schema, FK-Free Delete, and Purge ───────────────────────────────────

describe('endpoint_verifications schema and purgeSoftDeleted', () => {
  it('ensureEndpointVerificationsSchema is idempotent, creates expected columns & index, and zero triggers', () => {
    const mem = new Database(':memory:')
    ensureEndpointVerificationsSchema(mem)
    ensureEndpointVerificationsSchema(mem)

    const table = mem.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = 'endpoint_verifications'"
    ).get()
    assert.ok(table, 'endpoint_verifications table must exist')
    assert.ok(!/REFERENCES\s+services/i.test(table.sql), 'must not define FK referencing services')

    const cols = mem.prepare('PRAGMA table_info(endpoint_verifications)').all().map(c => c.name)
    assert.deepEqual(cols, [
      'service_id',
      'checked_at',
      'claims_json',
      'checks_json',
      'pass_score',
      'evidence_hash',
      'error',
    ])

    const idx = mem.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_endpoint_verifications_checked_at'"
    ).get()
    assert.ok(idx, 'idx_endpoint_verifications_checked_at must exist')

    const triggerCount = mem.prepare(
      "SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'trigger'"
    ).get().c
    assert.equal(triggerCount, 0, 'must not create any SQLite triggers')
    mem.close()
  })

  it('allows DELETE FROM services WHERE id = ? under PRAGMA foreign_keys = ON', () => {
    const mem = makeMemoryDb({ withVerifications: true })
    mem.prepare(
      "INSERT INTO services (id, name, url, protocol, source) VALUES ('svc-fk', 'FK Test', 'https://api.example.com/v1', 'x402', 'bazaar')"
    ).run()

    persistVerification(mem, {
      service_id: 'svc-fk',
      checked_at: '2026-12-29T12:00:00.000Z',
      claims: { protocol: 'x402' },
      checks: [{ name: 'method_check', status: 'pass' }],
      pass_score: 1,
      evidence_hash: 'a'.repeat(64),
      error: null,
    })

    // Deleting the service row must succeed with foreign_keys = ON
    assert.doesNotThrow(() => {
      mem.prepare("DELETE FROM services WHERE id = 'svc-fk'").run()
    })
    assert.equal(mem.prepare("SELECT id FROM services WHERE id = 'svc-fk'").get(), undefined)
    mem.close()
  })

  it('purgeSoftDeleted cleans up endpoint_verifications rows and still succeeds when table is absent', () => {
    // With endpoint_verifications present
    const memWith = makeMemoryDb({ withVerifications: true })
    memWith.prepare(
      "INSERT INTO services (id, name, url, protocol, source, provider_deleted, deleted_at) VALUES ('svc-old', 'Old', 'https://old.example.com/a', 'x402', 'bazaar', 1, datetime('now', '-45 days'))"
    ).run()
    persistVerification(memWith, {
      service_id: 'svc-old',
      checked_at: '2026-12-01T00:00:00.000Z',
      claims: { protocol: 'x402' },
      checks: [],
      pass_score: 0,
      evidence_hash: 'b'.repeat(64),
      error: null,
    })

    const removed1 = purgeSoftDeleted(memWith, 30)
    assert.equal(removed1, 1)
    assert.equal(getVerification(memWith, 'svc-old'), null)
    memWith.close()

    // Without endpoint_verifications table (legacy test DBs)
    const memWithout = makeMemoryDb({ withVerifications: false })
    memWithout.prepare(
      "INSERT INTO services (id, name, url, protocol, source, provider_deleted, deleted_at) VALUES ('svc-legacy', 'Legacy', 'https://old.example.com/b', 'x402', 'bazaar', 1, datetime('now', '-45 days'))"
    ).run()
    const removed2 = purgeSoftDeleted(memWithout, 30)
    assert.equal(removed2, 1)
    memWithout.close()
  })
})

// ─── 2. Protocol Challenge & Price Validation ───────────────────────────────

describe('x402 semantic validation', () => {
  it('passes x402 V2 header with valid USDC amount matching price_usd', async () => {
    const headerVal = encodeX402Header({
      x402Version: 2,
      accepts: [{
        scheme: 'exact',
        network: 'eip155:8453',
        asset: BASE_USDC,
        payTo: PAY_TO_EVM,
        amount: '10000', // $0.01
      }],
    })

    const res = await verifyServiceClaims({
      id: 'svc-x402-v2',
      url: 'https://api.example.com/v2/data',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.01,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': headerVal } }),
    })

    assert.equal(res.error, null)
    assert.equal(res.pass_score, 1)
    const byName = Object.fromEntries(res.checks.map(c => [c.name, c]))
    assert.equal(byName.method_check.status, 'pass')
    assert.equal(byName.challenge_x402.status, 'pass')
    assert.equal(byName.price_consistency.status, 'pass')
    assert.equal(byName.mpp_idempotency_key.status, 'not_applicable')
    assert.equal(byName.input_schema_check.status, 'not_applicable')
    assert.equal(byName.discovery_check.status, 'not_applicable')
  })

  it('reads x402 V1 body directly on GET without HEAD-first shortcut', async () => {
    const methodsSeen = []
    const v1Body = JSON.stringify({
      x402Version: 1,
      accepts: [{
        scheme: 'exact',
        network: 'base',
        asset: BASE_USDC,
        payTo: PAY_TO_EVM,
        maxAmountRequired: '50000', // $0.05
      }],
    })

    const res = await verifyServiceClaims({
      id: 'svc-x402-v1',
      url: 'https://api.example.com/v1/data',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async (_url, init) => {
        methodsSeen.push(init.method)
        return makeResponse({ status: 402, body: v1Body })
      },
    })

    assert.deepEqual(methodsSeen, ['GET'], 'must issue GET directly without HEAD shortcut')
    assert.equal(res.pass_score, 1)
    const byName = Object.fromEntries(res.checks.map(c => [c.name, c]))
    assert.equal(byName.challenge_x402.status, 'pass')
    assert.equal(byName.price_consistency.status, 'pass')
  })

  it('rejects non-numeric, zero, negative, and decimal x402 amounts and missing network', async () => {
    const badAmounts = ['abc', '0', '-5', '1.5']
    for (const amount of badAmounts) {
      const headerVal = encodeX402Header({
        accepts: [{
          network: 'eip155:8453',
          asset: BASE_USDC,
          payTo: PAY_TO_EVM,
          amount,
        }],
      })
      const res = await verifyServiceClaims({
        id: `svc-bad-amt-${amount}`,
        url: 'https://api.example.com/bad',
        protocol: 'x402',
        http_method: 'GET',
      }, {
        resolveFn: PUBLIC_RESOLVE,
        fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': headerVal } }),
      })
      const check = res.checks.find(c => c.name === 'challenge_x402')
      assert.equal(check.status, 'fail', `amount=${amount} must fail`)
    }

    // Missing network
    const noNetHeader = encodeX402Header({
      accepts: [{
        asset: BASE_USDC,
        payTo: PAY_TO_EVM,
        amount: '10000',
      }],
    })
    const noNetRes = await verifyServiceClaims({
      id: 'svc-no-net',
      url: 'https://api.example.com/no-net',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': noNetHeader } }),
    })
    assert.equal(noNetRes.checks.find(c => c.name === 'challenge_x402').status, 'fail')
  })

  it('fails price_consistency on USD mismatch and marks non-USD native assets not_applicable', async () => {
    // USD mismatch: claims $0.50, challenge asks $0.01
    const mismatchHeader = encodeX402Header({
      accepts: [{
        network: 'eip155:8453',
        asset: BASE_USDC,
        payTo: PAY_TO_EVM,
        amount: '10000',
      }],
    })
    const mismatchRes = await verifyServiceClaims({
      id: 'svc-x402-mismatch',
      url: 'https://api.example.com/mismatch',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.50,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': mismatchHeader } }),
    })
    assert.equal(mismatchRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(mismatchRes.checks.find(c => c.name === 'price_consistency').status, 'fail')

    // Non-USD native asset (XNO on Nano) -> price_consistency must be not_applicable
    const nanoHeader = encodeX402Header({
      accepts: [{
        network: 'nano:mainnet',
        asset: 'XNO',
        payTo: 'nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3',
        amount: '100000000000000000000000000',
      }],
    })
    const nanoRes = await verifyServiceClaims({
      id: 'svc-x402-nano',
      url: 'https://api.example.com/nano',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': nanoHeader } }),
    })
    assert.equal(nanoRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(nanoRes.checks.find(c => c.name === 'price_consistency').status, 'not_applicable')

    // Lightning x402: valid BOLT11 passes, undecodable BOLT11 fails
    const lnValidHeader = encodeX402Header({
      accepts: [{
        network: 'bip122:000000000019d6689c085ae165831e93',
        asset: 'BTC',
        payTo: 'anonymous',
        amount: '2000',
        extra: { paymentMethod: 'lightning', invoice: VALID_BOLT11 },
      }],
    })
    const lnValidRes = await verifyServiceClaims({
      id: 'svc-x402-ln-ok',
      url: 'https://api.example.com/ln-x402',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': lnValidHeader } }),
    })
    assert.equal(lnValidRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(lnValidRes.checks.find(c => c.name === 'price_consistency').status, 'not_applicable')

    const lnBadHeader = encodeX402Header({
      accepts: [{
        network: 'bip122:000000000019d6689c085ae165831e93',
        asset: 'BTC',
        payTo: 'anonymous',
        amount: '2000',
        extra: { paymentMethod: 'lightning', invoice: UNDECODABLE_INVOICE },
      }],
    })
    const lnBadRes = await verifyServiceClaims({
      id: 'svc-x402-ln-bad',
      url: 'https://api.example.com/ln-x402-bad',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': lnBadHeader } }),
    })
    assert.equal(lnBadRes.checks.find(c => c.name === 'challenge_x402').status, 'fail')
  })

  it('evaluates price_consistency for Solana mainnet USDC and marks unknown SPL / devnet not_applicable (#699)', async () => {
    const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
    const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1'
    const SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
    const CUSTOM_SPL = 'Cv6bw86A111111111111111111111111111111111111'
    const SOLANA_PAYTO = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin'

    // Match: multi-accepts [unknown SPL, Solana mainnet USDC] at $0.05
    const solMatchHeader = encodeX402Header({
      x402Version: 2,
      accepts: [
        { network: SOLANA_MAINNET, asset: CUSTOM_SPL, payTo: SOLANA_PAYTO, amount: '50000' },
        { network: SOLANA_MAINNET, asset: SOLANA_USDC, payTo: SOLANA_PAYTO, amount: '50000' },
      ],
    })
    const solMatchRes = await verifyServiceClaims({
      id: 'svc-x402-sol-match',
      url: 'https://api.example.com/sol-usdc',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': solMatchHeader } }),
    })
    assert.equal(solMatchRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(solMatchRes.checks.find(c => c.name === 'price_consistency').status, 'pass')

    // Mismatch: claims $0.50, Solana USDC asks $0.05
    const solMismatchRes = await verifyServiceClaims({
      id: 'svc-x402-sol-mismatch',
      url: 'https://api.example.com/sol-usdc-mismatch',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.50,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': solMatchHeader } }),
    })
    assert.equal(solMismatchRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(solMismatchRes.checks.find(c => c.name === 'price_consistency').status, 'fail')

    // Unknown SPL token alone -> not_applicable
    const unknownSplHeader = encodeX402Header({
      x402Version: 2,
      accepts: [{ network: SOLANA_MAINNET, asset: CUSTOM_SPL, payTo: SOLANA_PAYTO, amount: '50000' }],
    })
    const unknownSplRes = await verifyServiceClaims({
      id: 'svc-x402-sol-spl',
      url: 'https://api.example.com/sol-spl',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': unknownSplHeader } }),
    })
    assert.equal(unknownSplRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(unknownSplRes.checks.find(c => c.name === 'price_consistency').status, 'not_applicable')

    // Solana devnet with mainnet USDC mint -> not_applicable
    const devnetHeader = encodeX402Header({
      x402Version: 2,
      accepts: [{ network: SOLANA_DEVNET, asset: SOLANA_USDC, payTo: SOLANA_PAYTO, amount: '50000' }],
    })
    const devnetRes = await verifyServiceClaims({
      id: 'svc-x402-sol-devnet',
      url: 'https://api.example.com/sol-devnet',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': devnetHeader } }),
    })
    assert.equal(devnetRes.checks.find(c => c.name === 'challenge_x402').status, 'pass')
    assert.equal(devnetRes.checks.find(c => c.name === 'price_consistency').status, 'not_applicable')
  })
})

describe('MPP semantic validation and Idempotency-Key', () => {
  it('validates MPP charge, parses lowercase payment alongside L402, and checks POST Idempotency-Key in single request', async () => {
    const reqPayload = encodeMppRequest({
      currency: TEMPO_USDC,
      amount: '25000', // $0.025
    })
    const combinedHeader = `L402 macaroon="${MATCHING_MACAROON}", invoice="${VALID_BOLT11}", payment id="chg_1", realm="api.example.com", method="tempo", intent="charge", request="${reqPayload}"`

    let fetchCount = 0
    let sentHeaders = null
    const res = await verifyServiceClaims({
      id: 'svc-mpp-post',
      url: 'https://api.example.com/mpp/generate',
      protocol: 'MPP',
      http_method: 'POST',
      price_usd: 0.025,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async (_url, init) => {
        fetchCount++
        sentHeaders = init.headers
        return makeResponse({ status: 402, headers: { 'WWW-Authenticate': combinedHeader } })
      },
    })

    assert.equal(fetchCount, 1, 'must reuse primary POST probe without duplicate request')
    assert.ok(sentHeaders['Idempotency-Key']?.startsWith('402index-claim-check-'))
    assert.equal(res.pass_score, 1)
    const byName = Object.fromEntries(res.checks.map(c => [c.name, c]))
    assert.equal(byName.challenge_mpp.status, 'pass')
    assert.equal(byName.price_consistency.status, 'pass')
    assert.equal(byName.mpp_idempotency_key.status, 'pass')
  })

  it('rejects garbage base64url request, missing currency, and negative amount', async () => {
    const badRequests = [
      '!!!not-base64url!!!',
      encodeMppRequest({ amount: '10000' }), // missing currency
      encodeMppRequest({ currency: 'usd', amount: '-10' }), // negative amount
      encodeMppRequest({ currency: 'usd', amount: '0' }), // zero amount
    ]

    for (const req of badRequests) {
      const header = `Payment id="x", realm="r", method="tempo", intent="charge", request="${req}"`
      const res = await verifyServiceClaims({
        id: 'svc-mpp-bad',
        url: 'https://api.example.com/mpp/bad',
        protocol: 'MPP',
        http_method: 'GET',
      }, {
        resolveFn: PUBLIC_RESOLVE,
        fetchFn: async () => makeResponse({ status: 402, headers: { 'WWW-Authenticate': header } }),
      })
      assert.equal(res.checks.find(c => c.name === 'challenge_mpp').status, 'fail', `req=${req} must fail`)
    }
  })

  it('fails mpp_idempotency_key on POST 500/200 or missing key, and marks GET-only MPP not_applicable', async () => {
    const validHeader = `Payment id="x", realm="r", method="tempo", intent="charge", request="${encodeMppRequest({ currency: 'usd', amount: '100' })}"`

    // POST returning 500
    const res500 = await verifyServiceClaims({
      id: 'svc-mpp-500',
      url: 'https://api.example.com/mpp/500',
      protocol: 'MPP',
      http_method: 'POST',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 500 }),
    })
    assert.equal(res500.checks.find(c => c.name === 'mpp_idempotency_key').status, 'fail')

    // POST returning 200
    const res200 = await verifyServiceClaims({
      id: 'svc-mpp-200',
      url: 'https://api.example.com/mpp/200',
      protocol: 'MPP',
      http_method: 'POST',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 200 }),
    })
    assert.equal(res200.checks.find(c => c.name === 'mpp_idempotency_key').status, 'fail')

    // POST via probeFn missing idempotencyKeySent
    const resMissingKey = await verifyServiceClaims({
      id: 'svc-mpp-nokey',
      url: 'https://api.example.com/mpp/nokey',
      protocol: 'MPP',
      http_method: 'POST',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      probeFn: async () => ({ httpStatus: 402, wwwAuthenticate: validHeader, idempotencyKeySent: false }),
    })
    assert.equal(resMissingKey.checks.find(c => c.name === 'mpp_idempotency_key').status, 'fail')

    // GET-only MPP -> not_applicable
    const resGet = await verifyServiceClaims({
      id: 'svc-mpp-get',
      url: 'https://api.example.com/mpp/get',
      protocol: 'MPP',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'WWW-Authenticate': validHeader } }),
    })
    assert.equal(resGet.checks.find(c => c.name === 'mpp_idempotency_key').status, 'not_applicable')

    // Dynamic MPP pricing -> challenge passes, price_consistency is not_applicable
    const dynamicHeader = `Payment id="dyn_1", realm="r", method="tempo", intent="charge", request="${encodeMppRequest({ currency: TEMPO_USDC, dynamic: true })}"`
    const resDynamic = await verifyServiceClaims({
      id: 'svc-mpp-dynamic',
      url: 'https://api.example.com/mpp/dynamic',
      protocol: 'MPP',
      http_method: 'GET',
      price_usd: 0.05,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'WWW-Authenticate': dynamicHeader } }),
    })
    assert.equal(resDynamic.checks.find(c => c.name === 'challenge_mpp').status, 'pass')
    assert.equal(resDynamic.checks.find(c => c.name === 'price_consistency').status, 'not_applicable')
  })
})

describe('L402 and dual-protocol (both) semantic validation', () => {
  it('passes valid decodable BOLT11 + matching payment hash + offline price_sats match', async () => {
    const res = await verifyServiceClaims({
      id: 'svc-l402-ok',
      url: 'https://api.example.com/l402',
      protocol: 'L402',
      http_method: 'GET',
      price_sats: 2000, // VALID_BOLT11 is 20u = 2000 sats
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: { 'WWW-Authenticate': `L402 macaroon="${MATCHING_MACAROON}", invoice="${VALID_BOLT11}"` },
      }),
    })

    assert.equal(res.pass_score, 1)
    const byName = Object.fromEntries(res.checks.map(c => [c.name, c]))
    assert.equal(byName.challenge_l402.status, 'pass')
    assert.equal(byName.price_consistency.status, 'pass')
  })

  it('fails undecodable BOLT11 even when regex passes, fails payment_hash mismatch, and fails price_sats mismatch', async () => {
    const undecodableRes = await verifyServiceClaims({
      id: 'svc-l402-undecodable',
      url: 'https://api.example.com/l402/bad-inv',
      protocol: 'L402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: { 'WWW-Authenticate': `L402 macaroon="${MATCHING_MACAROON}", invoice="${UNDECODABLE_INVOICE}"` },
      }),
    })
    assert.equal(undecodableRes.checks.find(c => c.name === 'challenge_l402').status, 'fail')

    const hashMismatchRes = await verifyServiceClaims({
      id: 'svc-l402-hash',
      url: 'https://api.example.com/l402/hash',
      protocol: 'L402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: { 'WWW-Authenticate': `L402 macaroon="${MISMATCHED_MACAROON}", invoice="${VALID_BOLT11}"` },
      }),
    })
    assert.equal(hashMismatchRes.checks.find(c => c.name === 'challenge_l402').status, 'fail')

    const priceMismatchRes = await verifyServiceClaims({
      id: 'svc-l402-price',
      url: 'https://api.example.com/l402/price',
      protocol: 'L402',
      http_method: 'GET',
      price_sats: 500, // invoice is 2000 sats
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: { 'WWW-Authenticate': `L402 macaroon="${MATCHING_MACAROON}", invoice="${VALID_BOLT11}"` },
      }),
    })
    assert.equal(priceMismatchRes.checks.find(c => c.name === 'challenge_l402').status, 'pass')
    assert.equal(priceMismatchRes.checks.find(c => c.name === 'price_consistency').status, 'fail')
  })

  it('expands protocol === "both" to validate L402 and x402 independently', async () => {
    const x402Header = encodeX402Header({
      accepts: [{
        network: 'eip155:8453',
        asset: BASE_USDC,
        payTo: PAY_TO_EVM,
        amount: '10000',
      }],
    })

    // Both valid
    const bothOk = await verifyServiceClaims({
      id: 'svc-both-ok',
      url: 'https://api.example.com/both',
      protocol: 'both',
      http_method: 'GET',
      price_usd: 0.01,
      price_sats: 2000,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: {
          'WWW-Authenticate': `L402 macaroon="${MATCHING_MACAROON}", invoice="${VALID_BOLT11}"`,
          'PAYMENT-REQUIRED': x402Header,
        },
      }),
    })
    assert.equal(bothOk.pass_score, 1)
    assert.equal(bothOk.checks.find(c => c.name === 'challenge_l402').status, 'pass')
    assert.equal(bothOk.checks.find(c => c.name === 'challenge_x402').status, 'pass')

    // Only L402 valid, x402 missing -> partial score
    const halfOk = await verifyServiceClaims({
      id: 'svc-both-half',
      url: 'https://api.example.com/both',
      protocol: 'both',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: {
          'WWW-Authenticate': `L402 macaroon="${MATCHING_MACAROON}", invoice="${VALID_BOLT11}"`,
        },
      }),
    })
    assert.equal(halfOk.checks.find(c => c.name === 'challenge_l402').status, 'pass')
    assert.equal(halfOk.checks.find(c => c.name === 'challenge_x402').status, 'fail')
    assert.ok(halfOk.pass_score > 0 && halfOk.pass_score < 1)
  })
})

// ─── 3. HTTP Method and input_schema Validation ─────────────────────────────

describe('http_method and input_schema verification', () => {
  it('dispatches exact declared GET, POST, PUT, DELETE methods and flags 405/5xx/200', async () => {
    const x402Header = encodeX402Header({
      accepts: [{ network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '1000' }],
    })

    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      let seenMethod = null
      let seenBody = null
      const res = await verifyServiceClaims({
        id: `svc-method-${method}`,
        url: 'https://api.example.com/resource',
        protocol: 'x402',
        http_method: method,
        probe_body: '{"hello":"world"}',
      }, {
        resolveFn: PUBLIC_RESOLVE,
        fetchFn: async (_url, init) => {
          seenMethod = init.method
          seenBody = init.body
          return makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } })
        },
      })
      assert.equal(seenMethod, method)
      if (method === 'POST' || method === 'PUT') {
        assert.equal(seenBody, '{"hello":"world"}')
      } else {
        assert.equal(seenBody, undefined)
      }
      assert.equal(res.checks.find(c => c.name === 'method_check').status, 'pass')
    }

    const statusCases = [
      [405, 'http_405'],
      [503, 'http_5xx'],
      [200, 'http_200_unpaywalled'],
    ]
    for (const [status, expectedReason] of statusCases) {
      const res = await verifyServiceClaims({
        id: `svc-status-${status}`,
        url: 'https://api.example.com/resource',
        protocol: 'x402',
        http_method: 'GET',
      }, {
        resolveFn: PUBLIC_RESOLVE,
        fetchFn: async () => makeResponse({ status }),
      })
      const mc = res.checks.find(c => c.name === 'method_check')
      assert.equal(mc.status, 'fail')
      assert.equal(mc.reason, expectedReason)
    }
  })

  it('validates standard JSON Schema and Bazaar HTTP input_schema formats and rejects invalid values', async () => {
    const x402Header = encodeX402Header({
      accepts: [{ network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '1000' }],
    })
    const runSchema = async (input_schema) => verifyServiceClaims({
      id: 'svc-schema',
      url: 'https://api.example.com/schema',
      protocol: 'x402',
      http_method: 'POST',
      input_schema,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } }),
    })

    // Absent / empty -> not_applicable
    assert.equal((await runSchema(null)).checks.find(c => c.name === 'input_schema_check').status, 'not_applicable')
    assert.equal((await runSchema('   ')).checks.find(c => c.name === 'input_schema_check').status, 'not_applicable')

    // Valid standard JSON Schema
    const validJsonSchema = JSON.stringify({
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer' } },
      required: ['query'],
    })
    assert.equal((await runSchema(validJsonSchema)).checks.find(c => c.name === 'input_schema_check').status, 'pass')

    // Valid Bazaar HTTP descriptor
    const validBazaar = JSON.stringify({
      type: 'http',
      method: 'POST',
      bodyType: 'json',
      queryParams: { format: 'json' },
      pathParams: { id: 'US' },
      headerParams: { 'X-Custom': '1' },
    })
    assert.equal((await runSchema(validBazaar)).checks.find(c => c.name === 'input_schema_check').status, 'pass')

    // Invalid cases
    const invalidSchemas = [
      '{not-json',
      'null',
      '42',
      '"hello"',
      '[1, 2, 3]',
      JSON.stringify({ type: 'bogus_type' }),
      JSON.stringify({ type: 'object', properties: { a: 'not-an-object' } }),
      JSON.stringify({ type: 'object', required: [123] }),
      JSON.stringify({ type: 'http', method: 'INVALID_VERB' }),
      JSON.stringify({ type: 'http', queryParams: ['not-an-object'] }),
    ]
    for (const bad of invalidSchemas) {
      const r = await runSchema(bad)
      assert.equal(r.checks.find(c => c.name === 'input_schema_check').status, 'fail', `schema=${bad} must fail`)
    }
  })
})

// ─── 4. SSRF, Streaming Body Cap, Zero Auth Headers, Opt-in Discovery ───────

describe('SSRF defenses, streaming cap, forbidden headers, and opt-in discovery', () => {
  it('blocks file://, userinfo, loopback, link-local, RFC1918, hex-mapped IPv6, and multi-record private DNS', async () => {
    let fetchCalled = false
    const guardFetch = async () => {
      fetchCalled = true
      return makeResponse({ status: 402 })
    }

    const blockedUrls = [
      'file:///etc/passwd',
      'https://alice:secret@api.example.com/v1',
      'http://127.0.0.1/api',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5/internal',
      'http://[::ffff:127.0.0.1]/secret',
      'http://[::1]/secret',
    ]

    for (const url of blockedUrls) {
      const res = await verifyServiceClaims({
        id: 'svc-ssrf',
        url,
        protocol: 'x402',
        http_method: 'GET',
        input_schema: JSON.stringify({ type: 'object' }),
      }, {
        resolveFn: PUBLIC_RESOLVE,
        fetchFn: guardFetch,
      })
      assert.equal(fetchCalled, false, `fetchFn must not be called for ${url}`)
      assert.equal(res.pass_score, 0, `SSRF-blocked ${url} must score 0 even with valid input_schema`)
      assert.ok(res.error, `SSRF-blocked ${url} must set sanitized error`)
      assert.ok(!res.error.includes('alice:secret'), 'userinfo must never leak into error')
    }

    // Multi-record DNS returning [publicIp, privateIp]
    const mixedDnsRes = await verifyServiceClaims({
      id: 'svc-ssrf-dns',
      url: 'https://dual-dns.example.com/api',
      protocol: 'x402',
      http_method: 'GET',
      input_schema: JSON.stringify({ type: 'object' }),
    }, {
      resolveFn: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ],
      fetchFn: guardFetch,
    })
    assert.equal(fetchCalled, false)
    assert.equal(mixedDnsRes.pass_score, 0)
    assert.ok(mixedDnsRes.error)
  })

  it('blocks redirect hop to private IP using redirect: "manual"', async () => {
    const urlsFetched = []
    const res = await verifyServiceClaims({
      id: 'svc-redir-ssrf',
      url: 'https://public.example.com/start',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: async (hostname) => {
        if (hostname === 'public.example.com') return [{ address: '93.184.216.34', family: 4 }]
        return [{ address: '169.254.169.254', family: 4 }]
      },
      fetchFn: async (url, init) => {
        urlsFetched.push(url)
        assert.equal(init.redirect, 'manual')
        return makeResponse({
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        })
      },
    })

    assert.deepEqual(urlsFetched, ['https://public.example.com/start'])
    assert.equal(res.pass_score, 0)
    assert.ok(res.error)
  })

  it('cancels streaming reader immediately when response exceeds maxBodyBytes', async () => {
    let chunksPulled = 0
    let canceled = false
    const bigStream = new ReadableStream({
      pull(controller) {
        chunksPulled++
        controller.enqueue(new Uint8Array(1024))
      },
      cancel() {
        canceled = true
      },
    })

    const res = await verifyServiceClaims({
      id: 'svc-big-body',
      url: 'https://api.example.com/huge',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      maxBodyBytes: 2048,
      fetchFn: async () => ({
        status: 402,
        headers: new Headers(),
        body: bigStream,
      }),
    })

    assert.equal(canceled, true, 'reader.cancel() must be called when maxBodyBytes is exceeded')
    assert.ok(chunksPulled <= 4, `should stop streaming early, pulled ${chunksPulled} chunks`)
    assert.equal(res.pass_score, 0)
    assert.ok(res.error)

    // Early Content-Length rejection cancels body without acquiring reader
    let clCanceled = false
    let clPulled = false
    const clStream = new ReadableStream({
      pull(controller) {
        clPulled = true
        controller.enqueue(new Uint8Array(16))
      },
      cancel() {
        clCanceled = true
      },
    }, { highWaterMark: 0 })
    const clRes = await verifyServiceClaims({
      id: 'svc-cl-big',
      url: 'https://api.example.com/huge-cl',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      maxBodyBytes: 1024,
      fetchFn: async () => ({
        status: 402,
        headers: new Headers({ 'Content-Length': '999999' }),
        body: clStream,
      }),
    })
    assert.equal(clCanceled, true)
    assert.equal(clPulled, false)
    assert.equal(clRes.pass_score, 0)
  })

  it('blocks SSRF before calling probeFn, rejects hosting-disabled 402s, enforces maxRedirects <= 3, and SSRF-guards discovery', async () => {
    // probeFn must not be invoked when primary URL fails SSRF
    let probeCalled = false
    const ssrfProbeRes = await verifyServiceClaims({
      id: 'svc-ssrf-probe',
      url: 'http://127.0.0.1/internal',
      protocol: 'x402',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      probeFn: async () => {
        probeCalled = true
        return { httpStatus: 402 }
      },
    })
    assert.equal(probeCalled, false)
    assert.equal(ssrfProbeRes.pass_score, 0)

    // Vercel DEPLOYMENT_DISABLED 402 fails with pass_score 0
    const hostingRes = await verifyServiceClaims({
      id: 'svc-vercel-disabled',
      url: 'https://disabled.example.com/api',
      protocol: 'x402',
      input_schema: JSON.stringify({ type: 'object' }),
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({
        status: 402,
        headers: { 'x-vercel-error': 'DEPLOYMENT_DISABLED' },
      }),
    })
    assert.equal(hostingRes.pass_score, 0)
    assert.match(hostingRes.error, /hosting disabled/i)

    // maxRedirects capped at <= 3 even if caller passes 10
    let redirectHops = 0
    const redirLoopRes = await verifyServiceClaims({
      id: 'svc-redir-cap',
      url: 'https://loop.example.com/0',
      protocol: 'x402',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      maxRedirects: 10,
      fetchFn: async () => {
        redirectHops++
        return makeResponse({
          status: 302,
          headers: { Location: `https://loop.example.com/${redirectHops}` },
        })
      },
    })
    assert.equal(redirectHops, 4, 'initial request + at most 3 redirect hops = 4 fetches')
    assert.equal(redirLoopRes.pass_score, 0)

    // Opt-in discoveryUrl pointing to private IP is SSRF-blocked without calling fetchFn for discovery
    const x402Header = encodeX402Header({
      accepts: [{ network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '1000' }],
    })
    const fetchedUrls = []
    const discSsrfRes = await verifyServiceClaims({
      id: 'svc-disc-ssrf',
      url: 'https://api.example.com/v1',
      protocol: 'x402',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      checkDiscovery: true,
      discoveryUrl: 'http://127.0.0.1/openapi.json',
      fetchFn: async (url) => {
        fetchedUrls.push(url)
        return makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } })
      },
    })
    assert.deepEqual(fetchedUrls, ['https://api.example.com/v1'])
    const discCheck = discSsrfRes.checks.find(c => c.name === 'discovery_check')
    assert.equal(discCheck.status, 'fail')
    assert.equal(discCheck.reason, 'ssrf_blocked')
  })

  it('never sends Authorization, PAYMENT-SIGNATURE, X-PAYMENT, Payment, or Cookie headers', async () => {
    const capturedHeaders = []
    const forbidden = ['authorization', 'payment-signature', 'x-payment', 'payment', 'cookie']
    const x402Header = encodeX402Header({
      accepts: [{ network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '1000' }],
    })

    await verifyServiceClaims({
      id: 'svc-no-auth',
      url: 'https://api.example.com/paid',
      protocol: 'x402',
      http_method: 'POST',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      checkDiscovery: true,
      fetchFn: async (url, init) => {
        capturedHeaders.push(new Headers(init.headers || {}))
        if (url.endsWith('/.well-known/x402')) {
          return makeResponse({ status: 200, body: JSON.stringify({ resources: ['https://api.example.com/paid'] }) })
        }
        return makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } })
      },
    })

    assert.equal(capturedHeaders.length, 2)
    for (const hdrs of capturedHeaders) {
      for (const name of forbidden) {
        assert.equal(hdrs.get(name), null, `forbidden header ${name} must never be sent`)
      }
    }
  })

  it('keeps discovery opt-in by default and validates OpenAPI and /.well-known/x402 without persisting raw doc', async () => {
    const x402Header = encodeX402Header({
      accepts: [{ network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '1000' }],
    })

    // Default: checkDiscovery=false -> only 1 fetch
    let calls = 0
    const resDefault = await verifyServiceClaims({
      id: 'svc-disc-off',
      url: 'https://api.example.com/v1/weather',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => {
        calls++
        return makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } })
      },
    })
    assert.equal(calls, 1)
    assert.equal(resDefault.checks.find(c => c.name === 'discovery_check').status, 'not_applicable')

    // Opt-in OpenAPI discovery
    const openapiDoc = {
      openapi: '3.1.0',
      info: { title: 'RAW_DISCOVERY_SENTINEL_TITLE', version: '1.0.0' },
      paths: { '/v1/weather': { get: { summary: 'RAW_DISCOVERY_SENTINEL_BODY' } } },
    }
    const resOpenApi = await verifyServiceClaims({
      id: 'svc-disc-openapi',
      url: 'https://api.example.com/v1/weather',
      protocol: 'x402',
      http_method: 'GET',
      agent_spec_url: 'https://api.example.com/openapi.json',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      checkDiscovery: true,
      fetchFn: async (url) => {
        if (url === 'https://api.example.com/openapi.json') {
          return makeResponse({ status: 200, body: JSON.stringify(openapiDoc) })
        }
        return makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } })
      },
    })
    const discCheck = resOpenApi.checks.find(c => c.name === 'discovery_check')
    assert.equal(discCheck.status, 'pass')
    assert.equal(discCheck.kind, 'openapi')
    assert.equal(discCheck.http_status, 200)
    assert.equal(discCheck.path_matched, true)
    assert.ok(!JSON.stringify(resOpenApi).includes('RAW_DISCOVERY_SENTINEL'), 'must not store raw discovery body')

    // Opt-in /.well-known/x402 discovery
    const wellKnownDoc = {
      resources: ['https://api.example.com/v1/weather'],
      secretNotes: 'RAW_WELLKNOWN_SENTINEL',
    }
    const resWellKnown = await verifyServiceClaims({
      id: 'svc-disc-wk',
      url: 'https://api.example.com/v1/weather',
      protocol: 'x402',
      http_method: 'GET',
    }, {
      resolveFn: PUBLIC_RESOLVE,
      checkDiscovery: true,
      fetchFn: async (url) => {
        if (url === 'https://api.example.com/.well-known/x402') {
          return makeResponse({ status: 200, body: JSON.stringify(wellKnownDoc) })
        }
        return makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } })
      },
    })
    const wkCheck = resWellKnown.checks.find(c => c.name === 'discovery_check')
    assert.equal(wkCheck.status, 'pass')
    assert.equal(wkCheck.kind, 'well_known_x402')
    assert.equal(wkCheck.path_matched, true)
    assert.ok(!JSON.stringify(resWellKnown).includes('RAW_WELLKNOWN_SENTINEL'))
  })
})

// ─── 5. Determinism, Unprobeable, and Persistence ───────────────────────────

describe('determinism, unprobeable short-circuit, and SQLite persistence', () => {
  it('canonicalJson sorts nested keys deterministically', () => {
    const a = canonicalJson({ b: 1, a: { d: 4, c: 3 }, arr: [{ z: 1, y: 2 }] })
    const b = canonicalJson({ a: { c: 3, d: 4 }, arr: [{ y: 2, z: 1 }], b: 1 })
    assert.equal(a, b)
    assert.equal(a, '{"a":{"c":3,"d":4},"arr":[{"y":2,"z":1}],"b":1}')
  })

  it('produces identical evidence_hash across runs with differing timestamps, latencies, and rotating tokens', async () => {
    const service = {
      id: 'svc-det',
      url: 'https://api.example.com/mpp-l402',
      protocol: 'MPP',
      http_method: 'POST',
      price_usd: 0.01,
    }

    const req1 = encodeMppRequest({ currency: TEMPO_USDC, amount: '10000' })
    const run1 = await verifyServiceClaims(service, {
      resolveFn: PUBLIC_RESOLVE,
      probeFn: async () => ({
        httpStatus: 402,
        responseTimeMs: 42,
        idempotencyKeySent: true,
        wwwAuthenticate: `Payment id="rotating-id-111", realm="api.example.com", method="tempo", intent="charge", request="${req1}", expires="2026-12-29T12:00:00Z"`,
      }),
    })

    // Small pause so checked_at differs, plus different latency & rotating MPP id/expires
    await new Promise(r => setTimeout(r, 5))

    const run2 = await verifyServiceClaims(service, {
      resolveFn: PUBLIC_RESOLVE,
      probeFn: async () => ({
        httpStatus: 402,
        responseTimeMs: 987,
        idempotencyKeySent: true,
        wwwAuthenticate: `Payment id="rotating-id-999", realm="api.example.com", method="tempo", intent="charge", request="${req1}", expires="2027-01-01T00:00:00Z"`,
      }),
    })

    assert.equal(run1.evidence_hash, run2.evidence_hash)
    assert.match(run1.evidence_hash, /^[0-9a-f]{64}$/)
    assert.ok(!JSON.stringify(run1.checks).includes('rotating-id-111'))

    // Also verify L402 rotating macaroon token produces identical evidence_hash
    const l402Svc = { id: 'svc-l402-det', url: 'https://api.example.com/l402', protocol: 'L402', http_method: 'GET', price_sats: 2000 }
    const l1 = await verifyServiceClaims(l402Svc, {
      resolveFn: PUBLIC_RESOLVE,
      probeFn: async () => ({
        httpStatus: 402,
        responseTimeMs: 15,
        wwwAuthenticate: `L402 macaroon="${MATCHING_MACAROON}", invoice="${VALID_BOLT11}"`,
      }),
    })
    const l2 = await verifyServiceClaims(l402Svc, {
      resolveFn: PUBLIC_RESOLVE,
      probeFn: async () => ({
        httpStatus: 402,
        responseTimeMs: 555,
        wwwAuthenticate: `L402 macaroon="${ROTATED_MATCHING_MACAROON}", invoice="${VALID_BOLT11}"`,
      }),
    })
    assert.equal(l1.evidence_hash, l2.evidence_hash)
    assert.ok(!JSON.stringify(l1.checks).includes(MATCHING_MACAROON))
    assert.ok(!JSON.stringify(l1.checks).includes(VALID_BOLT11))
  })

  it('short-circuits unprobeable services with zero network calls and resolves safely on unexpected errors', async () => {
    let called = false
    const unprobeable = await verifyServiceClaims({
      id: 'svc-unprobeable',
      url: 'https://api.example.com/gw',
      protocol: 'x402',
      probe_status: 'unprobeable',
    }, {
      resolveFn: async () => { called = true; return PUBLIC_RESOLVE() },
      fetchFn: async () => { called = true; return makeResponse({ status: 402 }) },
    })

    assert.equal(called, false)
    assert.equal(unprobeable.pass_score, 0)
    assert.equal(unprobeable.error, 'service marked unprobeable')
    assert.deepEqual(unprobeable.checks, [{ name: 'probeable', status: 'fail', reason: 'unprobeable' }])

    // Transport error with sensitive URL/token -> resolves cleanly with sanitized error
    const errRes = await verifyServiceClaims({
      id: 'svc-err',
      url: 'https://api.example.com/fail',
      protocol: 'x402',
      http_method: 'GET',
      input_schema: JSON.stringify({ type: 'object' }),
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => {
        throw new Error('connect failed https://bob:test-secret-pw@api.example.com/fail?api_key=test-key Bearer test-tok')
      },
    })
    assert.equal(errRes.pass_score, 0)
    assert.ok(errRes.error)
    assert.ok(!errRes.error.includes('test-secret-pw'))
    assert.ok(!errRes.error.includes('test-key'))
    assert.ok(!errRes.error.includes('test-tok'))
  })

  it('persists, upserts, and reads verifications against real :memory: SQLite with WeakMap statement isolation', async () => {
    const mem1 = makeMemoryDb({ withVerifications: true })
    const mem2 = makeMemoryDb({ withVerifications: true })

    assert.equal(getVerification(mem1, 'missing-id'), null)

    const x402Header = encodeX402Header({
      accepts: [{ network: 'eip155:8453', asset: BASE_USDC, payTo: PAY_TO_EVM, amount: '10000' }],
    })
    const res1 = await verifyServiceClaims({
      id: 'svc-persist',
      url: 'https://api.example.com/v1',
      protocol: 'x402',
      http_method: 'GET',
      price_usd: 0.01,
    }, {
      resolveFn: PUBLIC_RESOLVE,
      fetchFn: async () => makeResponse({ status: 402, headers: { 'PAYMENT-REQUIRED': x402Header } }),
    })

    persistVerification(mem1, res1)
    const loaded1 = getVerification(mem1, 'svc-persist')
    assert.ok(loaded1)
    assert.equal(loaded1.service_id, 'svc-persist')
    assert.equal(loaded1.pass_score, 1)
    assert.equal(loaded1.evidence_hash, res1.evidence_hash)
    assert.equal(typeof loaded1.claims_json, 'string')
    assert.equal(typeof loaded1.checks_json, 'string')
    assert.deepEqual(loaded1.claims, res1.claims)
    assert.deepEqual(loaded1.checks, res1.checks)
    assert.equal(loaded1.error, null)

    // Upsert with updated score and verify WeakMap isolation on mem2
    persistVerification(mem1, { ...res1, pass_score: 1.5, error: 'updated' }) // clamps > 1 to 1
    const updated1 = getVerification(mem1, 'svc-persist')
    assert.equal(updated1.pass_score, 1)
    assert.equal(updated1.error, 'updated')

    assert.equal(getVerification(mem2, 'svc-persist'), null, 'second DB handle must be isolated')
    persistVerification(mem2, { ...res1, pass_score: -0.5 }) // clamps < 0 to 0
    assert.equal(getVerification(mem2, 'svc-persist').pass_score, 0)

    mem1.close()
    mem2.close()
  })
})
