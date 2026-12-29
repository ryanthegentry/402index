import { describe, it, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import dns from 'dns'
import express from 'express'
import db from '../src/db.js'
import { parseMppChallenge, detectProtocol } from '../src/services/detect-protocol.js'
import { formatProbeSteps } from '../src/services/probe-live.js'
import { parseMppCurrency, normalizeMppEndpoint } from '../src/aggregators/mpp-utils.js'
import registerRouter, { extractBonusPricing } from '../src/routes/api/register.js'
import { checkService } from '../src/health/checker.js'

// Credential-free fixture modeled on live KasGate HTTP 402 MPP response (issue #426)
const KASGATE_MAINNET_REQUEST = {
  amount: '60000000',
  currency: 'KAS',
  methodDetails: {
    network: 'kaspa:mainnet',
    merchantAmountSompi: '40000000',
    feeAmountSompi: '20000000',
  },
}
const KASGATE_MAINNET_B64 = Buffer.from(JSON.stringify(KASGATE_MAINNET_REQUEST)).toString('base64url')

const KASGATE_TESTNET_REQUEST = {
  amount: '60000000',
  currency: 'KAS',
  methodDetails: {
    network: 'kaspa:testnet-10',
    merchantAmountSompi: '40000000',
    feeAmountSompi: '20000000',
  },
}
const KASGATE_TESTNET_B64 = Buffer.from(JSON.stringify(KASGATE_TESTNET_REQUEST)).toString('base64url')

const KASGATE_SESSION_REQUEST = {
  amount: '60000000',
  currency: 'KAS',
  methodDetails: {
    depositUrl: 'https://gw.kasgate.example/v1/prepaid/deposits',
    network: 'kaspa:mainnet',
    sessionType: 'kasgate-prepaid',
  },
}
const KASGATE_SESSION_B64 = Buffer.from(JSON.stringify(KASGATE_SESSION_REQUEST)).toString('base64url')

const KASGATE_CHARGE_HEADER =
  `Payment id="mpp_fixture_charge", realm="gw.kasgate.example", method="kaspa", intent="charge", expires="2026-12-29T15:42:12Z", request="${KASGATE_MAINNET_B64}"`
const KASGATE_SESSION_HEADER =
  `Payment id="mpp_fixture_session", realm="gw.kasgate.example", method="kaspa", intent="session", expires="2026-12-29T15:42:12Z", request="${KASGATE_SESSION_B64}"`
const KASGATE_COMBINED_HEADER = `${KASGATE_CHARGE_HEADER}, ${KASGATE_SESSION_HEADER}`

describe('MPP method="kaspa" challenge parsing', () => {
  it('prefers charge intent when session challenge appears first in combined WWW-Authenticate header', () => {
    const reversed = `${KASGATE_SESSION_HEADER}, ${KASGATE_CHARGE_HEADER}`
    const parsed = parseMppChallenge(reversed)
    assert.ok(parsed)
    assert.equal(parsed.id, 'mpp_fixture_charge')
    assert.equal(parsed.method, 'kaspa')
    assert.equal(parsed.intent, 'charge')
    assert.equal(parsed.request, KASGATE_MAINNET_B64)
  })

  it('does not bleed optional fields from a second Payment challenge into the first', () => {
    const withSecondDesc = `${KASGATE_CHARGE_HEADER}, ${KASGATE_SESSION_HEADER}, description="session only"`
    const parsed = parseMppChallenge(withSecondDesc)
    assert.ok(parsed)
    assert.equal(parsed.id, 'mpp_fixture_charge')
    assert.equal(parsed.description, null)
  })

  it('detectProtocol validates KasGate combined MPP header', () => {
    const detections = detectProtocol({
      httpStatus: 402,
      wwwAuthenticate: KASGATE_COMBINED_HEADER,
      paymentRequired: null,
      responseBody: null,
    })
    const mpp = detections.find(d => d.protocol === 'MPP')
    assert.ok(mpp)
    assert.equal(mpp.valid, true)
    assert.equal(mpp.details.method, 'kaspa')
    assert.equal(mpp.details.intent, 'charge')
  })
})

describe('MPP method="kaspa" pricing extraction (extractBonusPricing)', () => {
  it('extracts KAS asset, kaspa:mainnet network, and null price_usd (never invents USD price)', () => {
    const pricing = extractBonusPricing({
      protocol: 'MPP',
      details: {
        method: 'kaspa',
        intent: 'charge',
        request: KASGATE_MAINNET_B64,
      },
    })
    assert.equal(pricing.payment_asset, 'KAS')
    assert.equal(pricing.payment_network, 'kaspa:mainnet')
    assert.equal(pricing.price_usd, null)
    assert.equal(pricing.price_sats, null)
  })

  it('extracts kaspa:testnet-10 from methodDetails.network on testnet challenges', () => {
    const pricing = extractBonusPricing({
      protocol: 'MPP',
      details: {
        method: 'kaspa',
        intent: 'charge',
        request: KASGATE_TESTNET_B64,
      },
    })
    assert.equal(pricing.payment_asset, 'KAS')
    assert.equal(pricing.payment_network, 'kaspa:testnet-10')
    assert.equal(pricing.price_usd, null)
  })

  it('falls back to Kaspa network and KAS asset when methodDetails.network is omitted', () => {
    const reqB64 = Buffer.from(JSON.stringify({ amount: '60000000', currency: 'KAS' })).toString('base64url')
    const pricing = extractBonusPricing({
      protocol: 'MPP',
      details: { method: 'kaspa', intent: 'charge', request: reqB64 },
    })
    assert.equal(pricing.payment_asset, 'KAS')
    assert.equal(pricing.payment_network, 'Kaspa')
    assert.equal(pricing.price_usd, null)
  })
})

describe('MPP method="kaspa" live probe formatting (formatProbeSteps.mppValidation)', () => {
  it('formats 60000000 sompi as 0.6 KAS on kaspa:mainnet (not $60.0000)', () => {
    const step = formatProbeSteps.mppValidation(true, {
      method: 'kaspa',
      intent: 'charge',
      request: KASGATE_MAINNET_B64,
    })
    assert.equal(step.valid, true)
    assert.ok(step.message.includes('kaspa/charge'), `expected kaspa/charge in: ${step.message}`)
    assert.ok(step.message.includes('0.6 KAS'), `expected 0.6 KAS in: ${step.message}`)
    assert.ok(step.message.includes('kaspa:mainnet'), `expected kaspa:mainnet in: ${step.message}`)
    assert.ok(!step.message.includes('$'), `must not format KAS with $ sign: ${step.message}`)
  })

  it('formats whole and smallest sompi amounts cleanly without scientific notation or dropped zeros', () => {
    const tenKasReq = Buffer.from(JSON.stringify({
      amount: '1000000000',
      currency: 'KAS',
      methodDetails: { network: 'kaspa:testnet-10' },
    })).toString('base64url')
    const tenStep = formatProbeSteps.mppValidation(true, { method: 'kaspa', intent: 'charge', request: tenKasReq })
    assert.ok(tenStep.message.includes('10 KAS'), `expected 10 KAS in: ${tenStep.message}`)
    assert.ok(tenStep.message.includes('kaspa:testnet-10'), `expected kaspa:testnet-10 in: ${tenStep.message}`)

    const oneSompiReq = Buffer.from(JSON.stringify({
      amount: '1',
      currency: 'KAS',
      methodDetails: { network: 'kaspa:mainnet' },
    })).toString('base64url')
    const oneStep = formatProbeSteps.mppValidation(true, { method: 'kaspa', intent: 'charge', request: oneSompiReq })
    assert.ok(oneStep.message.includes('0.00000001 KAS'), `expected 0.00000001 KAS in: ${oneStep.message}`)
  })
})

describe('MPP aggregator normalization for method="kaspa"', () => {
  it('parseMppCurrency recognizes KAS (case-insensitive)', () => {
    assert.equal(parseMppCurrency('KAS'), 'KAS')
    assert.equal(parseMppCurrency('kas'), 'KAS')
  })

  it('normalizeMppEndpoint sets KAS, kaspa:mainnet, and null price_usd', () => {
    const service = {
      id: 'kasgate',
      name: 'KasGate',
      url: 'https://gw.kasgate.example',
      description: 'Kaspa native paid APIs',
      categories: ['blockchain'],
      provider: { name: 'KasGate' },
    }
    const endpoint = {
      method: 'GET',
      path: '/p/gatekeeper/l1/network',
      description: 'L1 network info',
      payment: {
        intent: 'charge',
        method: 'kaspa',
        currency: 'KAS',
        amount: '60000000',
        methodDetails: { network: 'kaspa:mainnet' },
      },
    }
    const row = normalizeMppEndpoint(service, endpoint)
    assert.ok(row)
    assert.equal(row.payment_asset, 'KAS')
    assert.equal(row.payment_network, 'kaspa:mainnet')
    assert.equal(row.price_usd, null)
  })
})

describe('Health checker & primary registration backfill for MPP method="kaspa"', () => {
  const originalFetch = globalThis.fetch
  let dnsMock

  beforeEach(() => {
    dnsMock = mock.method(dns.promises, 'lookup', async () => ({ address: '93.184.216.34', family: 4 }))
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
    dnsMock.mock.restore()
  })

  it('checkService backfills NULL payment_asset and payment_network from live KasGate MPP challenge', async () => {
    const id = `kasgate-hc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const url = `https://gw.kasgate.example/p/gatekeeper/${id}`
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, consecutive_failures, http_method, price_usd, payment_asset, payment_network)
      VALUES (?, 'KasGate GateKeeper', ?, 'MPP', 'self-registered', 'active', 0, 'GET', NULL, NULL, NULL)
    `).run(id, url)

    globalThis.fetch = async () => ({
      status: 402,
      ok: false,
      headers: {
        get(name) {
          return name.toLowerCase() === 'www-authenticate' ? KASGATE_COMBINED_HEADER : null
        },
      },
      text: async () => '',
    })

    const svc = db.prepare('SELECT * FROM services WHERE id = ?').get(id)
    const outcome = await checkService(svc)
    assert.equal(outcome.healthStatus, 'healthy')

    const updated = db.prepare('SELECT payment_asset, payment_network, price_usd, price_sats FROM services WHERE id = ?').get(id)
    assert.equal(updated.payment_asset, 'KAS')
    assert.equal(updated.payment_network, 'kaspa:mainnet')
    assert.equal(updated.price_usd, null)
    assert.equal(updated.price_sats, null)
  })

  it('checkService does not overwrite existing non-null payment_asset or payment_network', async () => {
    const id = `kasgate-keep-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const url = `https://gw.kasgate.example/p/gatekeeper/${id}`
    db.prepare(`
      INSERT INTO services (id, name, url, protocol, source, status, consecutive_failures, http_method, payment_asset, payment_network)
      VALUES (?, 'KasGate Custom', ?, 'MPP', 'self-registered', 'active', 0, 'GET', 'KAS', 'kaspa:testnet-10')
    `).run(id, url)

    globalThis.fetch = async () => ({
      status: 402,
      ok: false,
      headers: {
        get(name) {
          return name.toLowerCase() === 'www-authenticate' ? KASGATE_COMBINED_HEADER : null
        },
      },
      text: async () => '',
    })

    const svc = db.prepare('SELECT * FROM services WHERE id = ?').get(id)
    await checkService(svc)

    const updated = db.prepare('SELECT payment_asset, payment_network FROM services WHERE id = ?').get(id)
    assert.equal(updated.payment_asset, 'KAS')
    assert.equal(updated.payment_network, 'kaspa:testnet-10')
  })

  it('POST /api/v1/register populates payment_asset and payment_network from primary MPP kaspa challenge when omitted', async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/v1', registerRouter)
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s))
    })
    const port = server.address().port

    try {
      globalThis.fetch = async (targetUrl, opts) => {
        if (String(targetUrl).startsWith(`http://127.0.0.1:${port}`)) {
          return originalFetch(targetUrl, opts)
        }
        return {
          status: 402,
          ok: false,
          headers: {
            get(name) {
              return name.toLowerCase() === 'www-authenticate' ? KASGATE_COMBINED_HEADER : null
            },
          },
          text: async () => '',
        }
      }

      const uniqueUrl = `https://gw.kasgate.example/p/gatekeeper/reg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const res = await originalFetch(`http://127.0.0.1:${port}/api/v1/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: uniqueUrl,
          name: 'KasGate GateKeeper',
          protocol: 'MPP',
        }),
      })
      const body = await res.json()
      assert.equal(res.status, 201, `expected 201, got ${res.status}: ${JSON.stringify(body)}`)
      assert.equal(body.service.payment_asset, 'KAS')
      assert.equal(body.service.payment_network, 'kaspa:mainnet')
      assert.equal(body.service.price_usd, null)
      assert.equal(body.service.price_sats, null)

      // Explicit caller-supplied metadata overrides extracted challenge defaults
      const explicitUrl = `https://gw.kasgate.example/p/gatekeeper/reg-explicit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const res2 = await originalFetch(`http://127.0.0.1:${port}/api/v1/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: explicitUrl,
          name: 'KasGate Explicit',
          protocol: 'MPP',
          payment_asset: 'KAS',
          payment_network: 'kaspa:testnet-10',
          price_usd: 0.02,
        }),
      })
      const body2 = await res2.json()
      assert.equal(res2.status, 201)
      assert.equal(body2.service.payment_asset, 'KAS')
      assert.equal(body2.service.payment_network, 'kaspa:testnet-10')
      assert.equal(body2.service.price_usd, 0.02)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
})
